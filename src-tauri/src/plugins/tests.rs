use super::*;
use crate::ssh;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;
use zip::write::SimpleFileOptions;

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("ag-plugin-test-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp test dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_sample_plugin_dir(dir: &Path, id: &str, permissions: &[&str], settings_schema: Value) {
    fs::create_dir_all(dir.join("dist")).unwrap();
    fs::create_dir_all(dir.join("assets")).unwrap();
    let manifest = json!({
        "apiVersion": 4,
        "id": id,
        "name": format!("Sample {id}"),
        "version": "1.2.3",
        "minHostVersion": "0.3.0",
        "description": "Test plugin",
        "category": "tools",
        "entry": {
            "frontend": "dist/index.mjs"
        },
        "permissions": permissions,
        "contributes": {
            "settingsSchema": settings_schema
        },
        "trust": {
            "publisher": "test-publisher"
        }
    });
    fs::write(
        dir.join("plugin.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("dist/index.mjs"),
        "export default { activate() {} };\n",
    )
    .unwrap();
    fs::write(dir.join("dist/style.css"), ".x { color: red; }\n").unwrap();
    fs::write(dir.join("assets/icon.svg"), "<svg></svg>").unwrap();
    fs::write(dir.join("notes.txt"), "not allowed mime").unwrap();
}

fn create_zip_from_entries(zip_path: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(zip_path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, bytes) in entries {
        writer.start_file(*name, opts).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
}

#[test]
fn manifest_validation_accepts_valid_and_rejects_invalid() {
    let valid = PluginManifest {
        api_version: 4,
        id: "com.acme.sample_1-a".to_owned(),
        name: "Sample".to_owned(),
        version: "0.1.0".to_owned(),
        entry: PluginEntry {
            frontend: "dist/index.mjs".to_owned(),
        },
        min_host_version: Some("0.3.0".to_owned()),
        description: Some("desc".to_owned()),
        category: Some("tools".to_owned()),
        permissions: vec!["storage.plugin".to_owned()],
        contributes: json!({}),
        trust: Value::Null,
    };
    validate_manifest(&valid).expect("valid manifest should pass");

    // Wrong API version
    let mut bad_api = valid.clone();
    bad_api.api_version = 3;
    assert!(validate_manifest(&bad_api).is_err());

    // Invalid IDs
    for bad_id in [
        "ab",
        "Upper.Id",
        "bad..id",
        "bad/id",
        "bad\\id",
        "-leading-dash",
        ".leading-dot",
        "has space",
    ] {
        let mut m = valid.clone();
        m.id = bad_id.to_owned();
        assert!(
            validate_manifest(&m).is_err(),
            "expected id '{bad_id}' to fail validation"
        );
    }

    // Entry traversal and disallowed extension
    for bad_entry in [
        "../outside.mjs",
        "/abs/index.mjs",
        "dist\\index.mjs",
        "dist/index.html",
        "",
    ] {
        let mut m = valid.clone();
        m.entry.frontend = bad_entry.to_owned();
        assert!(
            validate_manifest(&m).is_err(),
            "expected entry '{bad_entry}' to fail validation"
        );
    }

    // Incompatible minHostVersion
    let mut future_host = valid.clone();
    future_host.min_host_version = Some("99.0.0".to_owned());
    assert!(validate_manifest(&future_host).is_err());
}

#[tokio::test]
async fn agplugin_protocol_enforces_status_traversal_symlink_and_mime() {
    let tmp = TempDir::new("protocol");
    let host = PluginHost::new(tmp.path().join("host-plugins"));
    let plugin_dir = tmp.path().join("dev-plugin");
    let outside_secret = tmp.path().join("secret.mjs");
    fs::write(&outside_secret, "export const secret = 42;").unwrap();

    write_sample_plugin_dir(&plugin_dir, "com.test.assets", &[], json!({}));

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_secret, plugin_dir.join("dist/escape.mjs")).unwrap();
    }

    let info = host.dev_mount(&plugin_dir).await.unwrap();
    assert_eq!(info.status, PluginStatus::Enabled);
    assert_eq!(info.base_url, plugin_base_url("com.test.assets"));

    // Allowed ESM asset with cache-buster query
    let resp = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/dist/index.mjs?v=2",
    )
    .await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.content_type, "text/javascript; charset=utf-8");
    assert!(String::from_utf8_lossy(&resp.body).contains("activate"));

    // Also supports agplugin://<id>/... form
    let resp_direct = resolve_plugin_asset(&host, Some("com.test.assets"), "/dist/style.css").await;
    assert_eq!(resp_direct.status, 200);
    assert_eq!(resp_direct.content_type, "text/css; charset=utf-8");

    // SVG asset allowed
    let resp_svg = resolve_plugin_asset(
        &host,
        Some("agplugin.localhost"),
        "/com.test.assets/assets/icon.svg",
    )
    .await;
    assert_eq!(resp_svg.status, 200);
    assert_eq!(resp_svg.content_type, "image/svg+xml");

    // Disallowed MIME (.txt) -> 403
    let resp_txt = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/notes.txt",
    )
    .await;
    assert_eq!(resp_txt.status, 403);

    // Path traversal attempts -> 403
    for attack in [
        "/com.test.assets/../secret.mjs",
        "/com.test.assets/%2e%2e/secret.mjs",
        "/com.test.assets/dist/%2e%2e/%2e%2e/secret.mjs",
        "/com.test.assets/dist\\index.mjs",
    ] {
        let r = resolve_plugin_asset(&host, Some("localhost"), attack).await;
        assert_eq!(r.status, 403, "expected 403 for traversal '{attack}'");
    }

    // Symlink escaping plugin root -> 403
    #[cfg(unix)]
    {
        let r = resolve_plugin_asset(
            &host,
            Some("localhost"),
            "/com.test.assets/dist/escape.mjs",
        )
        .await;
        assert_eq!(r.status, 403);
    }

    // Missing file -> 404
    let missing = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/dist/does-not-exist.mjs",
    )
    .await;
    assert_eq!(missing.status, 404);

    // Disabled plugin -> 403
    host.disable_plugin("com.test.assets").await.unwrap();
    let disabled_resp = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/dist/index.mjs",
    )
    .await;
    assert_eq!(disabled_resp.status, 403);

    // Uninstalled plugin -> 403
    host.uninstall_plugin("com.test.assets").await.unwrap();
    let uninstalled_resp = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/dist/index.mjs",
    )
    .await;
    assert_eq!(uninstalled_resp.status, 403);
}

#[tokio::test]
async fn install_enable_disable_uninstall_purge_and_zipslip_protection() {
    let tmp = TempDir::new("lifecycle");
    let host = PluginHost::new(tmp.path().join("host-plugins"));

    // 1. Zip-slip archive must be rejected before touching installed/
    let bad_zip = tmp.path().join("evil.agplugin");
    create_zip_from_entries(&bad_zip, &[("../escape.txt", b"boom")]);
    assert!(host.install_package(&bad_zip).await.is_err());
    assert!(host.list_plugins().await.unwrap().is_empty());

    // 2. Valid .agplugin package
    let manifest_json = serde_json::to_vec(&json!({
        "apiVersion": 4,
        "id": "com.test.canary-999",
        "name": "Canary Plugin",
        "version": "1.0.0",
        "entry": { "frontend": "dist/index.mjs" },
        "permissions": ["storage.plugin"],
        "contributes": {
            "settingsSchema": {
                "type": "object",
                "properties": {
                    "label": { "type": "string" }
                }
            }
        }
    }))
    .unwrap();
    let pkg_zip = tmp.path().join("canary.agplugin");
    create_zip_from_entries(
        &pkg_zip,
        &[
            ("plugin.json", &manifest_json),
            ("dist/index.mjs", b"export default { activate() {} };"),
        ],
    );

    let installed = host.install_package(&pkg_zip).await.unwrap();
    assert_eq!(installed.id, "com.test.canary-999");
    assert_eq!(installed.source, PluginSource::Installed);
    assert_eq!(installed.status, PluginStatus::Enabled);
    assert_eq!(installed.granted_permissions, vec!["storage.plugin"]);
    assert!(installed.manifest_error.is_none());

    // Staging should be cleaned up
    assert_eq!(fs::read_dir(host.staging_dir()).unwrap().count(), 0);

    // Save settings & KV data
    host.set_settings("com.test.canary-999", json!({ "label": "hello" }))
        .await
        .unwrap();
    handle_storage_plugin(
        &host,
        "com.test.canary-999",
        &json!({ "op": "set", "key": "k1", "value": 123 }),
    )
    .await
    .unwrap();

    // Disable -> Enable
    let disabled = host.disable_plugin("com.test.canary-999").await.unwrap();
    assert_eq!(disabled.status, PluginStatus::Disabled);
    let reenabled = host.enable_plugin("com.test.canary-999").await.unwrap();
    assert_eq!(reenabled.status, PluginStatus::Enabled);

    // Ordinary uninstall preserves installed/<id> and data/<id>
    host.uninstall_plugin("com.test.canary-999").await.unwrap();
    let list = host.list_plugins().await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].status, PluginStatus::Uninstalled);
    assert!(host.installed_dir().join("com.test.canary-999").is_dir());
    assert!(host.plugin_data_dir("com.test.canary-999").is_dir());

    // Purge deletes installed/<id>, data/<id>, and state entry
    host.purge_plugin("com.test.canary-999").await.unwrap();
    assert!(!host.installed_dir().join("com.test.canary-999").exists());
    assert!(!host.plugin_data_dir("com.test.canary-999").exists());
    assert!(host.list_plugins().await.unwrap().is_empty());

    // Dev mount + purge must NOT delete the developer's source directory
    let dev_dir = tmp.path().join("my-dev-plugin");
    write_sample_plugin_dir(&dev_dir, "com.test.dev-keep", &[], json!({}));
    host.dev_mount(&dev_dir).await.unwrap();
    host.set_settings("com.test.dev-keep", json!({ "a": 1 }))
        .await
        .unwrap();
    host.purge_plugin("com.test.dev-keep").await.unwrap();
    assert!(dev_dir.join("plugin.json").is_file());
    assert!(!host.plugin_data_dir("com.test.dev-keep").exists());
}

#[tokio::test]
async fn settings_persistence_and_schema_validation() {
    let tmp = TempDir::new("settings");
    let host = PluginHost::new(tmp.path().join("host-plugins"));
    let dev_dir = tmp.path().join("plugin");
    write_sample_plugin_dir(
        &dev_dir,
        "com.test.settings-demo",
        &[],
        json!({
            "type": "object",
            "properties": {
                "enabledFlag": { "type": "boolean" },
                "opacity": { "type": "number", "minimum": 0, "maximum": 100 },
                "mode": { "type": "string", "enum": ["calm", "vivid"] }
            }
        }),
    );
    host.dev_mount(&dev_dir).await.unwrap();

    // Missing settings returns empty object
    let initial = host.get_settings("com.test.settings-demo").await.unwrap();
    assert_eq!(initial, json!({}));

    // Valid patch persists
    let updated = host
        .set_settings(
            "com.test.settings-demo",
            json!({ "enabledFlag": true, "opacity": 75, "mode": "calm" }),
        )
        .await
        .unwrap();
    assert_eq!(
        updated,
        json!({ "enabledFlag": true, "opacity": 75, "mode": "calm" })
    );

    // Partial merge preserves existing keys
    let merged = host
        .set_settings("com.test.settings-demo", json!({ "opacity": 50 }))
        .await
        .unwrap();
    assert_eq!(
        merged,
        json!({ "enabledFlag": true, "opacity": 50, "mode": "calm" })
    );

    // Type mismatch rejected
    assert!(
        host.set_settings("com.test.settings-demo", json!({ "enabledFlag": "yes" }))
            .await
            .is_err()
    );
    // Range violation rejected
    assert!(
        host.set_settings("com.test.settings-demo", json!({ "opacity": 150 }))
            .await
            .is_err()
    );
    // Enum violation rejected
    assert!(
        host.set_settings("com.test.settings-demo", json!({ "mode": "neon" }))
            .await
            .is_err()
    );

    // Persisted file untouched by rejected patches
    let reloaded = host.get_settings("com.test.settings-demo").await.unwrap();
    assert_eq!(
        reloaded,
        json!({ "enabledFlag": true, "opacity": 50, "mode": "calm" })
    );
}

#[tokio::test]
async fn permission_guard_and_storage_and_host_sanitization() {
    let tmp = TempDir::new("permissions");
    let host = PluginHost::new(tmp.path().join("host-plugins"));
    let dev_dir = tmp.path().join("plugin");
    write_sample_plugin_dir(&dev_dir, "com.test.guarded", &["storage.plugin"], json!({}));
    host.dev_mount(&dev_dir).await.unwrap();

    // Declared & granted -> allowed
    PermissionGuard::verify(&host, "com.test.guarded", "storage.plugin")
        .await
        .expect("declared + granted capability should succeed");

    // Undeclared -> denied
    assert!(
        PermissionGuard::verify(&host, "com.test.guarded", "hosts.list")
            .await
            .is_err()
    );

    // Revoke grant -> denied even though still declared
    host.set_granted_permissions("com.test.guarded", vec![])
        .await
        .unwrap();
    assert!(
        PermissionGuard::verify(&host, "com.test.guarded", "storage.plugin")
            .await
            .is_err()
    );

    // Re-grant, then disable -> denied when disabled
    host.set_granted_permissions("com.test.guarded", vec!["storage.plugin".to_owned()])
        .await
        .unwrap();
    host.disable_plugin("com.test.guarded").await.unwrap();
    assert!(
        PermissionGuard::verify(&host, "com.test.guarded", "storage.plugin")
            .await
            .is_err()
    );

    // Re-enable and exercise storage.plugin CRUD + 5 MiB guard
    host.enable_plugin("com.test.guarded").await.unwrap();
    handle_storage_plugin(
        &host,
        "com.test.guarded",
        &json!({ "op": "set", "key": "counter", "value": 7 }),
    )
    .await
    .unwrap();
    let got = handle_storage_plugin(
        &host,
        "com.test.guarded",
        &json!({ "op": "get", "key": "counter" }),
    )
    .await
    .unwrap();
    assert_eq!(got, json!({ "key": "counter", "value": 7, "exists": true }));

    let listed = handle_storage_plugin(&host, "com.test.guarded", &json!({ "op": "list" }))
        .await
        .unwrap();
    assert_eq!(listed, json!({ "keys": ["counter"] }));

    let del = handle_storage_plugin(
        &host,
        "com.test.guarded",
        &json!({ "op": "delete", "key": "counter" }),
    )
    .await
    .unwrap();
    assert_eq!(del, json!({ "ok": true, "key": "counter", "deleted": true }));

    // Oversized KV payload (> 5 MiB) rejected
    let huge = "x".repeat(MAX_KV_FILE_BYTES + 1024);
    assert!(
        handle_storage_plugin(
            &host,
            "com.test.guarded",
            &json!({ "op": "set", "key": "blob", "value": huge }),
        )
        .await
        .is_err()
    );

    // Host sanitization must never expose privateKeyPath/user/password flags
    let raw_hosts = vec![ssh::Host {
        alias: "prod".to_owned(),
        label: "Production".to_owned(),
        kind: ssh::TargetKind::Ssh,
        hostname: "10.0.0.5".to_owned(),
        user: "secret-admin".to_owned(),
        port: 2222,
        wsl_distro: None,
        auth_method: Some(ssh::AuthMethod::PrivateKey),
        private_key_path: Some("/home/user/.ssh/id_ed25519".to_owned()),
        has_password: true,
        has_passphrase: true,
    }];
    let sanitized_json = serde_json::to_value(sanitize_hosts(&raw_hosts)).unwrap();
    let obj = sanitized_json[0].as_object().unwrap();
    assert_eq!(obj.len(), 5);
    assert_eq!(obj["alias"], "prod");
    assert_eq!(obj["label"], "Production");
    assert_eq!(obj["kind"], "ssh");
    assert_eq!(obj["hostname"], "10.0.0.5");
    assert_eq!(obj["port"], 2222);
    assert!(!obj.contains_key("privateKeyPath"));
    assert!(!obj.contains_key("user"));
    assert!(!obj.contains_key("hasPassword"));
    assert!(!obj.contains_key("hasPassphrase"));
    assert!(!obj.contains_key("authMethod"));
}

#[tokio::test]
async fn canary_discovery_dev_unmount_telemetry_and_camel_case_json() {
    let tmp = TempDir::new("canary-json");
    let host = PluginHost::new(tmp.path().join("host-plugins"));
    fs::create_dir_all(host.installed_dir()).unwrap();

    // Drop a brand-new unseen plugin directly into installed/<id>/
    let dropin_dir = host.installed_dir().join("com.test.dropin-42");
    write_sample_plugin_dir(
        &dropin_dir,
        "com.test.dropin-42",
        &["telemetry.read"],
        json!({}),
    );

    // Discovered automatically as disabled with no manifestError
    let listed = host.list_plugins().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "com.test.dropin-42");
    assert_eq!(listed[0].status, PluginStatus::Disabled);
    assert!(listed[0].manifest_error.is_none());

    // Verify exact camelCase JSON keys expected by frontend
    let serialized = serde_json::to_value(&listed[0]).unwrap();
    let obj = serialized.as_object().unwrap();
    for key in [
        "id",
        "name",
        "version",
        "apiVersion",
        "minHostVersion",
        "description",
        "category",
        "source",
        "trusted",
        "status",
        "rootPath",
        "baseUrl",
        "entryFrontend",
        "permissions",
        "grantedPermissions",
        "contributes",
        "manifestError",
    ] {
        assert!(
            obj.contains_key(key),
            "InstalledPluginInfo missing camelCase field '{key}'"
        );
    }

    // Enabling auto-discovered plugin grants declared permissions and enables it
    let enabled = host.enable_plugin("com.test.dropin-42").await.unwrap();
    assert_eq!(enabled.status, PluginStatus::Enabled);
    assert_eq!(enabled.granted_permissions, vec!["telemetry.read"]);
    PermissionGuard::verify(&host, "com.test.dropin-42", "telemetry.read")
        .await
        .expect("telemetry.read should be authorized");

    // Telemetry summary defaults safely without conversation text or secrets
    let default_tel = host.read_telemetry_summary(2, 1);
    let tel_json = serde_json::to_value(&default_tel).unwrap();
    assert_eq!(tel_json["cached"], false);
    assert_eq!(tel_json["activeStreams"], 2);
    assert_eq!(tel_json["connectedHostCount"], 1);
    assert_eq!(tel_json["totalRequests"], 0);

    // Dev mount + dev unmount removes state entry but preserves source directory
    let dev_dir = tmp.path().join("dev-unmount-src");
    write_sample_plugin_dir(&dev_dir, "com.test.dev-unmount", &[], json!({}));
    host.dev_mount(&dev_dir).await.unwrap();
    host.dev_unmount("com.test.dev-unmount").await.unwrap();
    assert!(dev_dir.join("plugin.json").is_file());
    assert!(host.get_state_entry("com.test.dev-unmount").await.is_none());
}

#[test]
fn rename_scan_rust_host_contains_no_hardcoded_optional_plugin_names() {
    let forbidden = [
        "optics",
        "hello-example",
        "ssh-toolkit",
        "mobile-connection",
        "doc-compactor",
    ];
    let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let this_file = fs::canonicalize(src_root.join("plugins/tests.rs")).unwrap();

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    let mut files = Vec::new();
    collect_rs_files(&src_root, &mut files);
    assert!(!files.is_empty());

    let mut violations = Vec::new();
    for file in files {
        if fs::canonicalize(&file).ok().as_ref() == Some(&this_file) {
            continue;
        }
        let content = fs::read_to_string(&file).unwrap().to_ascii_lowercase();
        for token in forbidden {
            if content.contains(token) {
                violations.push(format!("{}: contains '{token}'", file.display()));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "Rust host source must not hardcode optional plugin IDs:\n{}",
        violations.join("\n")
    );
}
