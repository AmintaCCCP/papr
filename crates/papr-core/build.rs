use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");

    // ONNX Runtime's CoreML shim (host_utils.mm.o / model.mm.o inside
    // `ort_sys`) calls `__isPlatformVersionAtLeast`, which only compiler-rt
    // provides, and the final macOS link does not add clang's runtime archive
    // (`-nodefaultlibs` on the app link drops it). Without it every macOS
    // binary that links the built-in engine fails with "Undefined symbols".
    // Link directives emitted here reach the final binary of every dependent,
    // so the desktop app and the CLI are both covered from one place.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos")
        || std::env::var("CARGO_FEATURE_BUILTIN_EMBEDDINGS").is_err()
    {
        return;
    }
    if let Ok(out) = Command::new("xcrun")
        .args(["clang", "-print-runtime-dir"])
        .output()
    {
        let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if out.status.success() && !dir.is_empty() {
            println!("cargo:rustc-link-search=native={dir}");
            println!("cargo:rustc-link-lib=static=clang_rt.osx");
        }
    }
}
