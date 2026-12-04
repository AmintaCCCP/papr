use std::process::Command;

fn main() {
    tauri_build::build();

    // Tauri's custom-protocol (release) link adds `-nodefaultlibs`, which drops
    // the compiler-rt archive clang normally links on its own. ONNX Runtime's
    // CoreML shim (`host_utils.mm.o` inside `ort_sys`) calls
    // `__isPlatformVersionAtLeast`, which only compiler-rt defines — without it
    // the arm64 macOS release link fails with "Undefined symbols". Re-add the
    // archive explicitly; with `-nodefaultlibs` nothing else provides it.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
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
}
