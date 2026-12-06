fn main() {
    // The app version lives in windows/package.json (tauri.conf.json points at it); tauri-build does not watch it.
    println!("cargo:rerun-if-changed=../package.json");
    tauri_build::build()
}
