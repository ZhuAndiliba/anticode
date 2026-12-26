use anticode::{ls::LsManager, remote::Remote, ssh::SshStore};
use tokio::io::{AsyncBufReadExt, BufReader};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let alias = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "local".to_owned());
    let config_dir = SshStore::default_app_config_dir()?;
    let _ = SshStore::migrate_legacy_config_dir(&config_dir);
    let store = SshStore::new(config_dir.clone());
    let ls = LsManager::new(config_dir);
    let target = store.resolve_target(&alias).await?;
    let custom_path = ls.custom_path(&alias).await?;
    let settings = store.get_settings().await?;
    let ls_proxy = settings.effective_ls_proxy(&alias);
    let remote = Remote::connect_target(
        target,
        &ls,
        custom_path.as_deref(),
        settings.effective_data_dir_mode(&alias),
        &ls_proxy,
    )
    .await?;
    for _ in 0..40 {
        if let Some(url) = remote.oauth_url() {
            println!("OAuth: {url}");
            println!("Submit the callback via non-echoing stdin; type status to probe GetStatus.");
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line == "status" {
            println!(
                "GetStatus: {:?}",
                remote.unary("GetStatus", serde_json::json!({})).await
            );
        } else if let Err(err) = remote.submit_callback(&line).await {
            eprintln!("{err}");
        }
    }
    Ok(())
}
