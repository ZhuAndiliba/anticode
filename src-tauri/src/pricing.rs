use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

pub const PRIMARY_PRICING_URL: &str = "https://zhuandiliba.github.io/anticode/pricing.json";
pub const FALLBACK_PRICING_URL: &str =
    "https://raw.githubusercontent.com/ZhuAndiliba/anticode/main/website/pricing.json";
pub const PRICING_SCHEMA_VERSION: u32 = 1;
pub const PRICING_CACHE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
pub const MAX_PRICING_BYTES: usize = 512 * 1024;
const MAX_RATE_USD: f64 = 10_000.0;
const MAX_RATES_COUNT: usize = 512;
const MAX_ALIASES_COUNT: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelPriceNext {
    pub input: f64,
    pub cache: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelPriceRate {
    pub model: String,
    pub input: f64,
    pub cache: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_ttl: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<ModelPriceNext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PricingCatalogDocument {
    pub schema_version: u32,
    pub verified_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd_to_cny_rate: Option<f64>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    #[serde(default)]
    pub rates: Vec<RemoteModelPriceRate>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PricingCatalogResponse {
    pub catalog: Option<PricingCatalogDocument>,
    pub fetched_at_ms: Option<u64>,
    pub from_cache: bool,
    pub source_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CustomModelPriceRate {
    pub model: String,
    pub input: f64,
    pub cache: f64,
    pub output: f64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PricingCacheFile {
    fetched_at_ms: u64,
    source_url: String,
    catalog: PricingCatalogDocument,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomPricingFile {
    #[serde(default)]
    rates: Vec<CustomModelPriceRate>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn normalize_model_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
        bail!("模型 ID 无效，请填写非空且不包含控制字符的模型名称。");
    }
    let normalized = trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    if normalized.is_empty() || normalized.len() > 128 {
        bail!("模型 ID 无效。");
    }
    Ok(normalized)
}

fn validate_rate_number(value: f64, field: &str) -> Result<f64> {
    if !value.is_finite() || value < 0.0 || value > MAX_RATE_USD {
        bail!("{field} 单价必须为 0 至 {MAX_RATE_USD} 之间的有效数字。");
    }
    Ok(value)
}

pub fn validate_pricing_document(mut doc: PricingCatalogDocument) -> Result<PricingCatalogDocument> {
    if doc.schema_version != PRICING_SCHEMA_VERSION {
        bail!(
            "Unsupported pricing catalog schema version {} (expected {PRICING_SCHEMA_VERSION}).",
            doc.schema_version
        );
    }
    doc.verified_at = doc.verified_at.trim().to_owned();
    if doc.verified_at.is_empty() || doc.verified_at.len() > 32 {
        bail!("Invalid verifiedAt in pricing catalog.");
    }
    if let Some(fx) = doc.usd_to_cny_rate
        && (!fx.is_finite() || fx <= 0.0 || fx > 100.0)
    {
        doc.usd_to_cny_rate = None;
    }
    if doc.rates.len() > MAX_RATES_COUNT {
        bail!("Pricing catalog contains too many model entries.");
    }
    if doc.aliases.len() > MAX_ALIASES_COUNT {
        bail!("Pricing catalog contains too many alias entries.");
    }

    let mut clean_aliases = BTreeMap::new();
    for (k, v) in doc.aliases {
        if let (Ok(ck), Ok(cv)) = (normalize_model_id(&k), normalize_model_id(&v)) {
            clean_aliases.insert(ck, cv);
        }
    }
    doc.aliases = clean_aliases;

    let mut clean_rates = Vec::with_capacity(doc.rates.len());
    for mut rate in doc.rates {
        rate.model = normalize_model_id(&rate.model)?;
        rate.input = validate_rate_number(rate.input, "input")?;
        rate.cache = validate_rate_number(rate.cache, "cache")?;
        rate.output = validate_rate_number(rate.output, "output")?;
        if let Some(cw) = rate.cache_write {
            rate.cache_write = Some(validate_rate_number(cw, "cacheWrite")?);
        }
        if let Some(ref mut next) = rate.next {
            next.input = validate_rate_number(next.input, "next.input")?;
            next.cache = validate_rate_number(next.cache, "next.cache")?;
            next.output = validate_rate_number(next.output, "next.output")?;
        }
        clean_rates.push(rate);
    }
    doc.rates = clean_rates;
    Ok(doc)
}

async fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(value)?;
    fs::write(&tmp, bytes).await?;
    #[cfg(not(unix))]
    if fs::try_exists(path).await.unwrap_or(false) {
        let _ = fs::remove_file(path).await;
    }
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

async fn fetch_pricing_from_urls(urls: &[&str]) -> Result<(PricingCatalogDocument, String)> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("anticode/", env!("CARGO_PKG_VERSION")))
        .build()?;

    let mut last_err: Option<anyhow::Error> = None;
    for &url in urls {
        match async {
            let mut resp = client
                .get(url)
                .send()
                .await
                .with_context(|| format!("Fetching {url}"))?
                .error_for_status()
                .with_context(|| format!("HTTP error fetching {url}"))?;

            if let Some(len) = resp.content_length()
                && len as usize > MAX_PRICING_BYTES
            {
                bail!("Pricing catalog exceeds size limit ({MAX_PRICING_BYTES} bytes).");
            }
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await.context("Reading pricing catalog body")? {
                if body.len().saturating_add(chunk.len()) > MAX_PRICING_BYTES {
                    bail!("Pricing catalog exceeds size limit ({MAX_PRICING_BYTES} bytes).");
                }
                body.extend_from_slice(&chunk);
            }
            let parsed: PricingCatalogDocument =
                serde_json::from_slice(&body).context("Parsing pricing catalog JSON")?;
            let validated = validate_pricing_document(parsed)?;
            Ok::<_, anyhow::Error>((validated, url.to_owned()))
        }
        .await
        {
            Ok(ok) => return Ok(ok),
            Err(err) => last_err = Some(err),
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("No pricing catalog URLs configured.")))
}

#[derive(Clone)]
pub struct PricingStore {
    config_dir: PathBuf,
    io_lock: Arc<Mutex<()>>,
}

impl PricingStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            io_lock: Arc::new(Mutex::new(())),
        }
    }

    fn cache_path(&self) -> PathBuf {
        self.config_dir.join("pricing_cache.json")
    }

    fn custom_path(&self) -> PathBuf {
        self.config_dir.join("custom_pricing.json")
    }

    async fn read_cache_unlocked(&self) -> Option<PricingCacheFile> {
        let bytes = fs::read(self.cache_path()).await.ok()?;
        let mut cached: PricingCacheFile = serde_json::from_slice(&bytes).ok()?;
        cached.catalog = validate_pricing_document(cached.catalog).ok()?;
        Some(cached)
    }

    pub async fn get_catalog(&self, force_refresh: bool) -> PricingCatalogResponse {
        self.get_catalog_from_urls(
            force_refresh,
            &[PRIMARY_PRICING_URL, FALLBACK_PRICING_URL],
        )
        .await
    }

    pub async fn get_catalog_from_urls(
        &self,
        force_refresh: bool,
        urls: &[&str],
    ) -> PricingCatalogResponse {
        let now = now_epoch_ms();
        let cached = {
            let _guard = self.io_lock.lock().await;
            self.read_cache_unlocked().await
        };

        if !force_refresh
            && let Some(ref c) = cached
            && now.saturating_sub(c.fetched_at_ms) < PRICING_CACHE_TTL_MS
        {
            return PricingCatalogResponse {
                catalog: Some(c.catalog.clone()),
                fetched_at_ms: Some(c.fetched_at_ms),
                from_cache: true,
                source_url: Some(c.source_url.clone()),
                error: None,
            };
        }

        match fetch_pricing_from_urls(urls).await {
            Ok((catalog, source_url)) => {
                let fetched_at_ms = now_epoch_ms();
                let record = PricingCacheFile {
                    fetched_at_ms,
                    source_url: source_url.clone(),
                    catalog: catalog.clone(),
                };
                {
                    let _guard = self.io_lock.lock().await;
                    let _ = atomic_write_json(&self.cache_path(), &record).await;
                }
                PricingCatalogResponse {
                    catalog: Some(catalog),
                    fetched_at_ms: Some(fetched_at_ms),
                    from_cache: false,
                    source_url: Some(source_url),
                    error: None,
                }
            }
            Err(err) => {
                let err_msg = format!("{err:#}");
                if let Some(c) = cached {
                    PricingCatalogResponse {
                        catalog: Some(c.catalog),
                        fetched_at_ms: Some(c.fetched_at_ms),
                        from_cache: true,
                        source_url: Some(c.source_url),
                        error: Some(err_msg),
                    }
                } else {
                    PricingCatalogResponse {
                        catalog: None,
                        fetched_at_ms: None,
                        from_cache: false,
                        source_url: None,
                        error: Some(err_msg),
                    }
                }
            }
        }
    }

    async fn read_custom_unlocked(&self) -> Result<CustomPricingFile> {
        match fs::read(self.custom_path()).await {
            Ok(bytes) => {
                let parsed: CustomPricingFile =
                    serde_json::from_slice(&bytes).context("Invalid custom_pricing.json")?;
                Ok(parsed)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                Ok(CustomPricingFile::default())
            }
            Err(err) => Err(err).context("Reading custom_pricing.json"),
        }
    }

    pub async fn get_custom_rates(&self) -> Result<Vec<CustomModelPriceRate>> {
        let _guard = self.io_lock.lock().await;
        let file = self.read_custom_unlocked().await?;
        Ok(file.rates)
    }

    pub async fn save_custom_rate(
        &self,
        model: &str,
        input: f64,
        cache: f64,
        output: f64,
    ) -> Result<Vec<CustomModelPriceRate>> {
        let model = normalize_model_id(model)?;
        let input = validate_rate_number(input, "输入")?;
        let cache = validate_rate_number(cache, "缓存读")?;
        let output = validate_rate_number(output, "输出")?;
        let updated_at_ms = now_epoch_ms();

        let _guard = self.io_lock.lock().await;
        let mut file = self.read_custom_unlocked().await.unwrap_or_default();
        if let Some(existing) = file.rates.iter_mut().find(|r| r.model == model) {
            existing.input = input;
            existing.cache = cache;
            existing.output = output;
            existing.updated_at_ms = updated_at_ms;
        } else {
            if file.rates.len() >= MAX_RATES_COUNT {
                bail!("自定义模型单价数量已达上限（{MAX_RATES_COUNT}）。");
            }
            file.rates.push(CustomModelPriceRate {
                model,
                input,
                cache,
                output,
                updated_at_ms,
            });
        }
        file.rates.sort_by(|a, b| a.model.cmp(&b.model));
        atomic_write_json(&self.custom_path(), &file).await?;
        Ok(file.rates)
    }

    pub async fn delete_custom_rate(&self, model: &str) -> Result<Vec<CustomModelPriceRate>> {
        let model = normalize_model_id(model)?;
        let _guard = self.io_lock.lock().await;
        let mut file = self.read_custom_unlocked().await.unwrap_or_default();
        let before = file.rates.len();
        file.rates.retain(|r| r.model != model);
        if file.rates.len() != before {
            atomic_write_json(&self.custom_path(), &file).await?;
        }
        Ok(file.rates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_website_pricing_json_is_valid_and_includes_gemini_helium() {
        let raw = include_str!("../../website/pricing.json");
        let parsed: PricingCatalogDocument =
            serde_json::from_str(raw).expect("website/pricing.json must be valid JSON");
        let validated =
            validate_pricing_document(parsed).expect("website/pricing.json must pass validation");
        assert_eq!(validated.schema_version, PRICING_SCHEMA_VERSION);
        let helium = validated
            .rates
            .iter()
            .find(|r| r.model == "gemini-helium")
            .expect("website/pricing.json must include gemini-helium");
        assert!((helium.input - 1.5).abs() < f64::EPSILON);
        assert!((helium.cache - 0.075).abs() < f64::EPSILON);
        assert!((helium.output - 7.5).abs() < f64::EPSILON);
        assert_eq!(
            validated.aliases.get("gemini-helium-medium").map(String::as_str),
            Some("gemini-helium")
        );
    }

    #[tokio::test]
    async fn custom_pricing_crud_and_remote_cache_work_end_to_end() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let root = std::env::temp_dir().join(format!("agd-pricing-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = PricingStore::new(root.clone());

        // Custom CRUD + validation
        assert!(store.save_custom_rate("", 1.0, 0.1, 5.0).await.is_err());
        assert!(store.save_custom_rate("gemini-x", -1.0, 0.1, 5.0).await.is_err());

        let saved = store
            .save_custom_rate("Gemini Helium", 1.5, 0.075, 7.5)
            .await
            .unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].model, "gemini-helium");

        let updated = store
            .save_custom_rate("gemini-helium", 2.0, 0.1, 8.0)
            .await
            .unwrap();
        assert_eq!(updated.len(), 1);
        assert!((updated[0].input - 2.0).abs() < f64::EPSILON);

        let after_delete = store.delete_custom_rate("gemini-helium").await.unwrap();
        assert!(after_delete.is_empty());

        // Remote fetch + 24h cache hit + offline fallback
        let payload = include_str!("../../website/pricing.json").to_owned();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let url = format!("http://{addr}/pricing.json");
        let first = store.get_catalog_from_urls(false, &[url.as_str()]).await;
        assert!(!first.from_cache);
        assert!(first.error.is_none());
        assert!(first.catalog.is_some());
        server.await.unwrap();

        // Second non-forced call uses 24h cache without hitting dead server
        let cached = store.get_catalog_from_urls(false, &[url.as_str()]).await;
        assert!(cached.from_cache);
        assert!(cached.error.is_none());
        assert!(cached.catalog.is_some());

        // Forced refresh against dead server preserves cached catalog + reports error
        let fallback = store.get_catalog_from_urls(true, &[url.as_str()]).await;
        assert!(fallback.from_cache);
        assert!(fallback.error.is_some());
        assert!(fallback.catalog.is_some());

        std::fs::remove_dir_all(root).unwrap();
    }
}
