fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        compile_macos_native();
    }

    tauri_build::build()
}

fn compile_macos_native() {
    use std::path::PathBuf;
    use std::process::Command;

    let sources = [
        "native/macos_ocr.m",
        "native/macos_hidden_bar.m",
        "native/macos_clipboard.m",
        "native/macos_selection.m",
        "native/macos_capture.m",
    ];
    for src in sources {
        println!("cargo:rerun-if-changed={src}");
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR missing"));
    let target = std::env::var("TARGET").unwrap_or_default();
    let arch = if target.starts_with("aarch64-") {
        "arm64"
    } else if target.starts_with("x86_64-") {
        "x86_64"
    } else {
        std::env::consts::ARCH
    };

    let mut objects = Vec::with_capacity(sources.len());
    for (idx, src) in sources.iter().enumerate() {
        let obj = out_dir.join(format!("macos_native_{idx}.o"));
        let status = Command::new("/usr/bin/clang")
            .args([
                "-fobjc-arc",
                "-O2",
                "-mmacosx-version-min=12.0",
                "-arch",
                arch,
                "-c",
                src,
                "-o",
            ])
            .arg(&obj)
            .status()
            .expect("failed to execute /usr/bin/clang for macOS native helpers");
        assert!(status.success(), "clang failed compiling {src}");
        objects.push(obj);
    }

    let lib_path = out_dir.join("libdoraemon_macos_native.a");
    let _ = std::fs::remove_file(&lib_path);
    let mut ar = Command::new("/usr/bin/ar");
    ar.arg("rcs").arg(&lib_path);
    for obj in &objects {
        ar.arg(obj);
    }
    let ar_status = ar
        .status()
        .expect("failed to execute /usr/bin/ar for libdoraemon_macos_native.a");
    assert!(ar_status.success(), "ar failed archiving macOS native helpers");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=doraemon_macos_native");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=Cocoa");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");
    println!("cargo:rustc-link-lib=framework=ApplicationServices");
    println!("cargo:rustc-link-lib=framework=ImageIO");
    println!("cargo:rustc-link-lib=framework=Vision");
    println!("cargo:rustc-link-lib=framework=Security");
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,UniformTypeIdentifiers");
}
