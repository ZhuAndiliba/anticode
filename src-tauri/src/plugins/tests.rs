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

    // Allowed ESM asset with legacy cache-buster query
    let resp = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/dist/index.mjs?v=2",
    )
    .await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.content_type, "text/javascript; charset=utf-8");
    assert!(String::from_utf8_lossy(&resp.body).contains("activate"));

    // Allowed ESM asset under virtual generation prefix (@g<n>/) for full relative-import cache busting
    let resp_gen = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/@g2/dist/index.mjs",
    )
    .await;
    assert_eq!(resp_gen.status, 200);
    assert_eq!(resp_gen.content_type, "text/javascript; charset=utf-8");
    assert!(String::from_utf8_lossy(&resp_gen.body).contains("activate"));

    // Also supports agplugin://<id>/... form (with and without @g<n>/ prefix)
    let resp_direct = resolve_plugin_asset(&host, Some("com.test.assets"), "/dist/style.css").await;
    assert_eq!(resp_direct.status, 200);
    assert_eq!(resp_direct.content_type, "text/css; charset=utf-8");

    let resp_direct_gen =
        resolve_plugin_asset(&host, Some("com.test.assets"), "/@g3/dist/style.css").await;
    assert_eq!(resp_direct_gen.status, 200);
    assert_eq!(resp_direct_gen.content_type, "text/css; charset=utf-8");

    // SVG asset allowed (including Windows agplugin.localhost + @g<n>/)
    let resp_svg = resolve_plugin_asset(
        &host,
        Some("agplugin.localhost"),
        "/com.test.assets/@g4/assets/icon.svg",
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

    // Path traversal attempts -> 403 (including under @g<n>/ generation prefix)
    for attack in [
        "/com.test.assets/../secret.mjs",
        "/com.test.assets/%2e%2e/secret.mjs",
        "/com.test.assets/dist/%2e%2e/%2e%2e/secret.mjs",
        "/com.test.assets/dist\\index.mjs",
        "/com.test.assets/@g2/../secret.mjs",
        "/com.test.assets/@g2/%2e%2e/secret.mjs",
        "/com.test.assets/@g2//etc/passwd",
        "/com.test.assets/@g2/",
    ] {
        let r = resolve_plugin_asset(&host, Some("localhost"), attack).await;
        assert_eq!(r.status, 403, "expected 403 for traversal '{attack}'");
    }

    // Non-numeric @g prefix is NOT stripped -> 404
    let bad_gen = resolve_plugin_asset(
        &host,
        Some("localhost"),
        "/com.test.assets/@gabc/dist/index.mjs",
    )
    .await;
    assert_eq!(bad_gen.status, 404);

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

    // Disabling then reinstalling/upgrading a package preserves Disabled status
    let disabled_again = host.disable_plugin("com.test.canary-999").await.unwrap();
    assert_eq!(disabled_again.status, PluginStatus::Disabled);
    let upgraded_while_disabled = host.install_package(&pkg_zip).await.unwrap();
    assert_eq!(upgraded_while_disabled.status, PluginStatus::Disabled);
    let list_after_upgrade = host.list_plugins().await.unwrap();
    assert_eq!(
        list_after_upgrade
            .iter()
            .find(|p| p.id == "com.test.canary-999")
            .map(|p| p.status),
        Some(PluginStatus::Disabled)
    );
    // Uninstalling then reinstalling re-enables cleanly as a fresh install
    host.uninstall_plugin("com.test.canary-999").await.unwrap();
    let reinstalled = host.install_package(&pkg_zip).await.unwrap();
    assert_eq!(reinstalled.status, PluginStatus::Enabled);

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

#[test]
fn minisign_official_pubkeys_and_tauri_signature_verification() {
    // Every compiled-in official public key must decode cleanly
    assert!(!OFFICIAL_PLUGIN_PUBKEYS.is_empty());
    for key in OFFICIAL_PLUGIN_PUBKEYS {
        decode_minisign_pubkey(key).expect("official minisign pubkey must decode");
    }

    // Real keypair + signature fixture generated via `npx tauri signer sign`
    let test_pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEU3RTNGNzgxRTZBREQzN0QKUldSOTA2M21nZmZqNTRPSDFZU1N5OStJc2g2Qk1WTDZBME8za3p2WEtjV0N0SzN4ZFo0Q1VDWlQK";
    let test_sig = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSOTA2M21nZmZqNTlzSVUyR2tmU2VtbnVhaUYxdFVUMTlFSTE4MXVZTlNMOXF4ak5MVXpZTmhISDYxeTd5TW1PeUhGOVVaMVVxK294QnRydTZ3Uk8vSWYwZjlDS1J2WUFrPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3NjQyNDMzCWZpbGU6cGF5bG9hZC5iaW4KblNqZURPM3RUQ0ora0NkTlpMaUwwakt1S1lsUDRpUEV0RUdXRk9EekNxalk0YUtuSU5nazhWc3lGRmhPUmdORnpOMUlLWHd0ZlNtR2MzM3loY0grQWc9PQo=";

    let payload = b"anticode-plugin-test-payload";
    verify_archive_signature(payload, test_sig, &[test_pubkey])
        .expect("valid tauri minisign signature should verify");

    // 1-byte tampered payload must fail
    let tampered = b"anticode-plugin-test-payloaD";
    assert!(verify_archive_signature(tampered, test_sig, &[test_pubkey]).is_err());

    // Wrong public key must fail
    assert!(verify_archive_signature(payload, test_sig, OFFICIAL_PLUGIN_PUBKEYS).is_err());

    // Malformed signature must fail
    assert!(verify_archive_signature(payload, "not-a-valid-sig", &[test_pubkey]).is_err());
}

#[test]
fn registry_parsing_compatibility_selection_and_url_validation() {
    assert!(validate_remote_https_url("https://example.com/registry.json", "源").is_ok());
    assert!(validate_remote_https_url("http://example.com/registry.json", "源").is_err());
    assert!(validate_remote_https_url("https://user:pass@example.com/r.json", "源").is_err());
    assert!(validate_remote_https_url("", "源").is_err());

    let sha = "a".repeat(64);
    let raw = serde_json::to_vec(&json!({
        "schemaVersion": 1,
        "updatedAt": "2026-12-19T00:00:00Z",
        "plugins": [
            {
                "id": "com.test.catalog-b",
                "name": "Catalog B",
                "description": "Plugin B",
                "category": "tools",
                "publisher": "official",
                "apiVersion": 4,
                "permissions": ["storage.plugin"],
                "latest": "0.2.0",
                "releases": [
                    {
                        "version": "0.3.0-beta.1",
                        "apiVersion": 4,
                        "minHostVersion": "0.3.0",
                        "permissions": ["storage.plugin"],
                        "assetName": "com.test.catalog-b-0.3.0-beta.1.agplugin",
                        "url": "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/com.test.catalog-b-0.3.0-beta.1.agplugin",
                        "sha256": sha,
                        "size": 1200,
                        "signature": "sig-beta",
                        "publishedAt": "2026-12-19T03:00:00Z",
                        "notes": "beta"
                    },
                    {
                        "version": "0.4.0",
                        "apiVersion": 4,
                        "minHostVersion": "99.0.0",
                        "permissions": ["storage.plugin"],
                        "assetName": "com.test.catalog-b-0.4.0.agplugin",
                        "url": "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/com.test.catalog-b-0.4.0.agplugin",
                        "sha256": sha,
                        "size": 1300,
                        "signature": "sig-future",
                        "publishedAt": "2026-12-19T04:00:00Z",
                        "notes": "future host"
                    },
                    {
                        "version": "0.2.0",
                        "apiVersion": 4,
                        "minHostVersion": "0.3.5",
                        "permissions": ["storage.plugin"],
                        "assetName": "com.test.catalog-b-0.2.0.agplugin",
                        "url": "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/com.test.catalog-b-0.2.0.agplugin",
                        "sha256": sha,
                        "size": 1100,
                        "signature": "sig-0.2.0",
                        "publishedAt": "2026-12-19T02:00:00Z",
                        "notes": "stable"
                    },
                    {
                        "version": "0.1.0",
                        "apiVersion": 4,
                        "minHostVersion": "0.3.0",
                        "permissions": ["storage.plugin"],
                        "assetName": "com.test.catalog-b-0.1.0.agplugin",
                        "url": "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/com.test.catalog-b-0.1.0.agplugin",
                        "sha256": sha,
                        "size": 1000,
                        "signature": "sig-0.1.0",
                        "publishedAt": "2026-12-19T01:00:00Z",
                        "notes": "initial"
                    }
                ]
            }
        ]
    }))
    .unwrap();

    let doc = parse_and_validate_registry_json(&raw).expect("valid registry should parse");
    // On host 0.3.7, skips 0.4.0 (needs 99.0.0) and prefers stable 0.2.0 over prerelease 0.3.0-beta.1
    let resolved = resolve_registry_for_host(
        doc.clone(),
        DEFAULT_PLUGIN_REGISTRY_URL.to_owned(),
        DEFAULT_PLUGIN_REGISTRY_URL.to_owned(),
        false,
        None,
        "0.3.7",
    );
    assert_eq!(resolved.plugins.len(), 1);
    assert_eq!(
        resolved.plugins[0]
            .compatible_release
            .as_ref()
            .unwrap()
            .version,
        "0.2.0"
    );

    // On older host 0.3.2, falls back to 0.1.0 (since 0.2.0 needs 0.3.5)
    let resolved_old = resolve_registry_for_host(
        doc,
        DEFAULT_PLUGIN_REGISTRY_URL.to_owned(),
        DEFAULT_PLUGIN_REGISTRY_URL.to_owned(),
        false,
        None,
        "0.3.2",
    );
    assert_eq!(
        resolved_old.plugins[0]
            .compatible_release
            .as_ref()
            .unwrap()
            .version,
        "0.1.0"
    );

    // Wrong schemaVersion must be rejected
    let bad_schema = serde_json::to_vec(&json!({
        "schemaVersion": 99,
        "updatedAt": "2026-12-19T00:00:00Z",
        "plugins": []
    }))
    .unwrap();
    assert!(parse_and_validate_registry_json(&bad_schema).is_err());
}

#[tokio::test]
async fn remote_install_verification_upgrade_preservation_and_permissions() {
    let tmp = TempDir::new("remote-install");
    let host = PluginHost::new(tmp.path().join("host-plugins"));

    let make_zip_bytes = |version: &str, perms: &[&str]| -> Vec<u8> {
        let zip_path = tmp.path().join(format!("pkg-{version}.agplugin"));
        let manifest = serde_json::to_vec(&json!({
            "apiVersion": 4,
            "id": "com.test.remote-pkg",
            "name": "Remote Sample",
            "version": version,
            "minHostVersion": "0.3.0",
            "entry": { "frontend": "dist/index.mjs" },
            "permissions": perms,
            "contributes": {}
        }))
        .unwrap();
        create_zip_from_entries(
            &zip_path,
            &[
                ("plugin.json", &manifest),
                ("dist/index.mjs", b"export default { activate() {} };"),
            ],
        );
        fs::read(&zip_path).unwrap()
    };

    let bytes_v1 = make_zip_bytes("1.0.0", &["storage.plugin", "hosts.list"]);
    let sha_v1 = compute_sha256_hex(&bytes_v1);

    // 1. Wrong SHA-256 rejected
    let bad_sha_req = RemotePluginInstallRequest {
        url: "https://example.com/pkg.agplugin".to_owned(),
        expected_id: Some("com.test.remote-pkg".to_owned()),
        expected_version: Some("1.0.0".to_owned()),
        expected_sha256: Some("0".repeat(64)),
        signature: None,
        require_trusted: false,
        granted_permissions: None,
    };
    assert!(
        verify_and_install_archive_bytes(&host, &bytes_v1, &bad_sha_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .is_err()
    );

    // 2. Missing signature when require_trusted=true rejected
    let need_sig_req = RemotePluginInstallRequest {
        expected_sha256: Some(sha_v1.clone()),
        require_trusted: true,
        ..bad_sha_req.clone()
    };
    assert!(
        verify_and_install_archive_bytes(&host, &bytes_v1, &need_sig_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .is_err()
    );

    // 3. Invalid signature rejected even when require_trusted=false
    let bad_sig_req = RemotePluginInstallRequest {
        expected_sha256: Some(sha_v1.clone()),
        signature: Some("invalid-signature".to_owned()),
        require_trusted: false,
        ..bad_sha_req.clone()
    };
    assert!(
        verify_and_install_archive_bytes(&host, &bytes_v1, &bad_sig_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .is_err()
    );

    // 4. Expected ID / version mismatch rejected
    let wrong_ver_req = RemotePluginInstallRequest {
        expected_version: Some("2.0.0".to_owned()),
        expected_sha256: Some(sha_v1.clone()),
        signature: None,
        require_trusted: false,
        ..bad_sha_req.clone()
    };
    assert!(
        verify_and_install_archive_bytes(&host, &bytes_v1, &wrong_ver_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .is_err()
    );

    // 5. Install v1.0.0 with subset of granted permissions (undeclared permission must be filtered out)
    let ok_v1_req = RemotePluginInstallRequest {
        expected_sha256: Some(sha_v1.clone()),
        signature: None,
        require_trusted: false,
        granted_permissions: Some(vec![
            "storage.plugin".to_owned(),
            "undeclared.evil".to_owned(),
        ]),
        ..bad_sha_req.clone()
    };
    let installed_v1 =
        verify_and_install_archive_bytes(&host, &bytes_v1, &ok_v1_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .expect("v1 install should succeed");
    assert_eq!(installed_v1.version, "1.0.0");
    assert!(!installed_v1.trusted);
    assert_eq!(installed_v1.granted_permissions, vec!["storage.plugin"]);

    // Persist settings & KV data
    host.set_settings("com.test.remote-pkg", json!({ "theme": "amber" }))
        .await
        .unwrap();
    handle_storage_plugin(
        &host,
        "com.test.remote-pkg",
        &json!({ "op": "set", "key": "saved", "value": "keep-me" }),
    )
    .await
    .unwrap();

    // 6. Inspect local v1.1.0 package before upgrading (with invalid sibling .sig rejected)
    let v11_path = tmp.path().join("pkg-1.1.0.agplugin");
    let bytes_v11 = make_zip_bytes("1.1.0", &["storage.plugin", "hosts.list"]);
    let sha_v11 = compute_sha256_hex(&bytes_v11);
    let preview = host.inspect_package(&v11_path).await.unwrap();
    assert_eq!(preview.id, "com.test.remote-pkg");
    assert_eq!(preview.version, "1.1.0");
    assert!(preview.already_installed);
    assert_eq!(preview.installed_version.as_deref(), Some("1.0.0"));
    assert!(!preview.trusted);

    let sibling_sig = tmp.path().join("pkg-1.1.0.agplugin.sig");
    fs::write(&sibling_sig, "corrupted-sig").unwrap();
    assert!(host.inspect_package(&v11_path).await.is_err());
    fs::remove_file(&sibling_sig).unwrap();

    // 7. Upgrade to v1.1.0 preserves settings & KV data
    let ok_v11_req = RemotePluginInstallRequest {
        url: "https://example.com/pkg-1.1.0.agplugin".to_owned(),
        expected_id: Some("com.test.remote-pkg".to_owned()),
        expected_version: Some("1.1.0".to_owned()),
        expected_sha256: Some(sha_v11),
        signature: None,
        require_trusted: false,
        granted_permissions: Some(vec!["storage.plugin".to_owned(), "hosts.list".to_owned()]),
    };
    let installed_v11 =
        verify_and_install_archive_bytes(&host, &bytes_v11, &ok_v11_req, OFFICIAL_PLUGIN_PUBKEYS)
            .await
            .unwrap();
    assert_eq!(installed_v11.version, "1.1.0");
    assert_eq!(
        installed_v11.granted_permissions,
        vec!["storage.plugin", "hosts.list"]
    );
    assert_eq!(
        host.get_settings("com.test.remote-pkg").await.unwrap(),
        json!({ "theme": "amber" })
    );
    assert_eq!(
        handle_storage_plugin(
            &host,
            "com.test.remote-pkg",
            &json!({ "op": "get", "key": "saved" }),
        )
        .await
        .unwrap()["value"],
        json!("keep-me")
    );

    // 8. set_granted_permissions filters undeclared permissions and returns fresh info
    let updated_info = host
        .set_granted_permissions(
            "com.test.remote-pkg",
            vec!["hosts.list".to_owned(), "not.declared".to_owned()],
        )
        .await
        .unwrap();
    assert_eq!(updated_info.granted_permissions, vec!["hosts.list"]);

    // 9. Registry URL persistence + cache round-trip
    assert_eq!(
        host.get_registry_url().await.unwrap(),
        DEFAULT_PLUGIN_REGISTRY_URL
    );
    assert!(
        host.set_registry_url(Some("http://insecure.example/reg.json".to_owned()))
            .await
            .is_err()
    );
    let custom = host
        .set_registry_url(Some("https://mirror.example.com/registry.json".to_owned()))
        .await
        .unwrap();
    assert_eq!(custom, "https://mirror.example.com/registry.json");
    assert_eq!(
        host.get_registry_url().await.unwrap(),
        "https://mirror.example.com/registry.json"
    );
    let reset = host.set_registry_url(None).await.unwrap();
    assert_eq!(reset, DEFAULT_PLUGIN_REGISTRY_URL);

    host.save_registry_cache(DEFAULT_PLUGIN_REGISTRY_URL, b"{\"schemaVersion\":1}")
        .await
        .unwrap();
    let (cached_url, cached_bytes) = host.load_registry_cache().await.unwrap();
    assert_eq!(cached_url, DEFAULT_PLUGIN_REGISTRY_URL);
    assert_eq!(cached_bytes, b"{\"schemaVersion\":1}");
}

#[tokio::test]
async fn browser_observe_capability_enforces_guard_sanitization_and_graceful_degradation() {
    let tmp = TempDir::new("browser-observe");
    let host = PluginHost::new(tmp.path().join("host-plugins"));

    // 1. Manifest accepts `browser.panel` slot and rejects unknown slot names
    let valid_manifest = PluginManifest {
        api_version: 4,
        id: "com.test.browser-lens".to_owned(),
        name: "Browser Lens".to_owned(),
        version: "0.1.0".to_owned(),
        entry: PluginEntry {
            frontend: "dist/index.mjs".to_owned(),
        },
        min_host_version: Some("0.4.0".to_owned()),
        description: None,
        category: Some("tools".to_owned()),
        permissions: vec![CAPABILITY_BROWSER_OBSERVE.to_owned()],
        contributes: json!({ "slots": ["browser.panel"] }),
        trust: Value::Null,
    };
    validate_manifest(&valid_manifest).expect("browser.panel slot must be valid");

    let mut invalid_slot = valid_manifest.clone();
    invalid_slot.contributes = json!({ "slots": ["browser.cdp.raw"] });
    assert!(validate_manifest(&invalid_slot).is_err());

    // 2. PermissionGuard blocks undeclared / ungranted / disabled `browser.observe`
    let plugin_dir = tmp.path().join("browser-lens");
    write_sample_plugin_dir(
        &plugin_dir,
        "com.test.browser-lens",
        &[CAPABILITY_BROWSER_OBSERVE],
        json!({}),
    );
    host.dev_mount(&plugin_dir).await.unwrap();
    PermissionGuard::verify(&host, "com.test.browser-lens", CAPABILITY_BROWSER_OBSERVE)
        .await
        .expect("declared + granted browser.observe must pass");

    host.set_granted_permissions("com.test.browser-lens", vec![])
        .await
        .unwrap();
    assert!(
        PermissionGuard::verify(&host, "com.test.browser-lens", CAPABILITY_BROWSER_OBSERVE)
            .await
            .is_err()
    );

    // 3. Graceful degradation when browser subsystem is unavailable / stopped
    let unavailable = handle_browser_observe(None).unwrap();
    assert_eq!(unavailable["available"], false);
    assert_eq!(unavailable["running"], false);
    assert_eq!(unavailable["tabs"], json!([]));
    assert_eq!(unavailable["recentConsoleErrors"], json!([]));

    // 4. Strict sanitization: strips query tokens, userinfo, non-HTTP(S) schemes (ws:// CDP),
    //    redacts Bearer/WS secrets in console errors, and caps console errors at 20 entries.
    let mut errors = Vec::new();
    for i in 1..=25u64 {
        errors.push(BrowserObserveConsoleError {
            seq: i,
            level: "error".into(),
            message: format!(
                "err-{i} Authorization: Bearer super_secret_token_xyz ws://127.0.0.1:9222/devtools/browser/abc"
            ),
            ts_ms: 1000 + i,
        });
    }
    let raw_snapshot = BrowserObserveSummary {
        available: true,
        running: true,
        active_tab_id: Some("tab-1".into()),
        tabs: vec![
            BrowserObserveTab {
                tab_id: "tab-1".into(),
                title: "Admin Bearer topsecret123".into(),
                url: "https://alice:hunter2@app.example.com:8443/dashboard?token=abc&code=999#frag".into(),
                active: true,
                loading: false,
                control_state: "humanTakeover".into(),
            },
            BrowserObserveTab {
                tab_id: "tab-2".into(),
                title: "CDP leak test".into(),
                url: "ws://127.0.0.1:9222/devtools/page/12345".into(),
                active: false,
                loading: false,
                control_state: "invalidState".into(),
            },
        ],
        recent_console_errors: errors,
        updated_at_ms: 9999,
    };

    let out = handle_browser_observe(Some(raw_snapshot)).unwrap();
    assert_eq!(out["available"], true);
    assert_eq!(out["tabs"][0]["url"], "https://app.example.com:8443/dashboard");
    assert!(!out["tabs"][0]["title"].as_str().unwrap().contains("topsecret123"));
    assert_eq!(out["tabs"][0]["controlState"], "humanTakeover");
    assert_eq!(out["tabs"][1]["url"], "[redacted]");
    assert_eq!(out["tabs"][1]["controlState"], "idle");

    let errs = out["recentConsoleErrors"].as_array().unwrap();
    assert_eq!(errs.len(), MAX_BROWSER_OBSERVE_CONSOLE_ERRORS);
    assert_eq!(errs[0]["seq"], 6); // keeps newest 20 (6..=25)
    assert_eq!(errs[19]["seq"], 25);
    let msg = errs[19]["message"].as_str().unwrap();
    assert!(!msg.contains("super_secret_token_xyz"));
    assert!(!msg.contains("9222/devtools"));
    assert!(msg.contains("[REDACTED]"));
    assert!(msg.contains("[REDACTED_WS_URL]"));
}
