//! The optional SQLx expander is a trusted build tool, never a server dependency.
#![forbid(unsafe_code)]

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../migrations");
    if std::path::Path::new("sqlx.toml").exists() {
        println!("cargo:rerun-if-changed=sqlx.toml");
    }

    #[cfg(all(feature = "prebind-migrations", not(feature = "inline-migrations")))]
    generate().expect("pinned SQLx migration expansion failed");
}

#[cfg(all(feature = "prebind-migrations", not(feature = "inline-migrations")))]
fn generate() -> Result<(), Box<dyn std::error::Error>> {
    use prebind_lite::{codec::Wire, Runtime};
    use std::{env, fs, path::PathBuf, time::Duration};

    const CONTRACT: &str = r#"{"name":"cloud_migrations","version":1,"methods":[{"name":"expand","params":[],"output":{"kind":"string"}}]}"#;
    println!("cargo:rerun-if-env-changed=REMAKE_MIGRATION_PROVIDER");
    println!("cargo:rerun-if-env-changed=REMAKE_MIGRATION_SHA256");
    let exe = PathBuf::from(env::var("REMAKE_MIGRATION_PROVIDER")?);
    let pin = env::var("REMAKE_MIGRATION_SHA256")?;
    if !exe.is_absolute() || exe.as_os_str().to_string_lossy().contains(['\n', '\r']) {
        return Err("expected an absolute provider path without line breaks".into());
    }
    println!("cargo:rerun-if-changed={}", exe.display());

    // No environment values or SQL parameters cross the build-time boundary.
    let keys = env::vars_os()
        .map(|(key, _)| key.into_string().map_err(|_| "non-UTF8 variable name"))
        .collect::<Result<Vec<_>, _>>()?;
    let excluded: Vec<_> = keys.iter().map(String::as_str).collect();
    let mut runtime = Runtime::spawn_excluding_env(&exe, &pin, Duration::from_secs(10), &excluded)?;
    let [method] = runtime.bind(CONTRACT, ["expand"])?;
    let expression: String = runtime.invoke(method, false, |w| ().encode(w), Wire::decode)?;
    drop(runtime);
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("migrator.rs"),
        expression,
    )?;
    Ok(())
}
