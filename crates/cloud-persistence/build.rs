fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(feature = "clever-pagination")]
    build_pagination();
}

#[cfg(feature = "clever-pagination")]
fn build_pagination() {
    use std::{env, path::PathBuf, process::Command};
    let dir = "../../experiments/clever";
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-changed={dir}/pagination.clvr");
    println!("cargo:rerun-if-changed={dir}/clever-toolchain");
    for (target, file) in [("c", "pagination.c"), ("rust", "bindings.rs")] {
        let mut cmd = Command::new("clever");
        cmd.current_dir(dir).args([target, "pagination.clvr"]);
        if target == "c" {
            cmd.arg("--require-noabort");
        }
        let status = cmd
            .arg("-o")
            .arg(out.join(file))
            .status()
            .expect("install Clever 0.4.2 for clever-pagination");
        assert!(status.success(), "clever {target} failed");
    }
    cc::Build::new()
        .file(out.join("pagination.c"))
        .compile("pagination");
}
