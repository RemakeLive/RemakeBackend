use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rustc-check-cfg=cfg(blood_catalog)");
    println!("cargo:rerun-if-env-changed=REMAKE_BLOOD_CATALOG");
    match env::var("REMAKE_BLOOD_CATALOG").as_deref() {
        Err(env::VarError::NotPresent) | Ok("0") => return,
        Ok("1") => println!("cargo:rustc-cfg=blood_catalog"),
        _ => panic!("REMAKE_BLOOD_CATALOG must be 0 or 1"),
    }
    let target = env::var("TARGET").unwrap();
    assert!(
        target == "x86_64-unknown-linux-gnu" && env::var("HOST").unwrap() == target,
        "blood-catalog has only been verified on native x86_64 Linux (glibc)"
    );
    for file in ["package.blood", "package.lock", "order.blood"] {
        println!("cargo:rerun-if-changed=blood/{file}");
    }
    println!("cargo:rerun-if-env-changed=BLOOD_CC");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mode = if env::var("PROFILE").unwrap() == "release" {
        "--release"
    } else {
        "--dev"
    };
    let status = Command::new("blood")
        .current_dir("blood")
        .args([
            "build",
            "catalog",
            mode,
            "--emit",
            "staticlib",
            "--emit-header",
        ])
        .arg(out.join("catalog.h"))
        .arg("-o")
        .arg(out.join("libcatalog.a"))
        .status()
        .expect("install Blood 0.0.22 and run blood pkg fetch in crates/cloud-api/blood");
    assert!(status.success(), "Blood catalog compilation failed");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=catalog");
}
