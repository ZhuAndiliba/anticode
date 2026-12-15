fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // Match Linux/macOS 8 MiB main-thread stack reserve on Windows (default is only 1 MiB).
        println!("cargo:rustc-link-arg=/STACK:8388608");
    }
    tauri_build::build()
}
