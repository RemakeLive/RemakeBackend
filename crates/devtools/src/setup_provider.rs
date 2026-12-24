//! Linux experiment. Only the built-in template is requested, never the user's configuration.
use anyhow::{ensure, Context, Result};
use prebind_lite::{codec::Wire, Runtime};
use sha2::{Digest, Sha256};
use std::{env, path::Path, time::Duration};

const CONTRACT: &str = r#"{"name":"setup","version":1,"methods":[{"name":"render","params":[],"output":{"kind":"string"}}]}"#;

pub fn connect() -> Result<(Runtime, u32)> {
    ensure!(
        cfg!(all(target_os = "linux", target_arch = "x86_64")),
        "setup provider requires Linux x86-64"
    );
    let path = env::var_os("REMAKE_SETUP_PROVIDER").context("missing REMAKE_SETUP_PROVIDER")?;
    let path = Path::new(&path);
    ensure!(path.is_absolute(), "provider path must be absolute");
    // Never accept a pin alongside an executable at runtime.
    let pin = option_env!("REMAKE_SETUP_SHA256").context("build with REMAKE_SETUP_SHA256")?;
    let keys = env::vars_os()
        .map(|(key, _)| {
            key.into_string()
                .map_err(|_| anyhow::anyhow!("cannot exclude non-UTF8 environment key"))
        })
        .collect::<Result<Vec<_>>>()?;
    let excluded = keys.iter().map(String::as_str).collect::<Vec<_>>();
    let runtime = Runtime::spawn_excluding_env(path, pin, Duration::from_secs(2), &excluded)?;
    let [method] = runtime.bind(CONTRACT, ["render"])?;
    Ok((runtime, method))
}

pub fn render(runtime: &mut Runtime, method: u32) -> Result<String> {
    let text: String = runtime.invoke(method, false, |writer| ().encode(writer), Wire::decode)?;
    // Pin the exact output from the unmodified setup command, including whitespace.
    ensure!(
        hex::encode(Sha256::digest(text.as_bytes()))
            == "e5a0205459411e86bb2af83be3f92c63b0d1bb756ec6b0075997118eb00a4b4f",
        "setup provider template mismatch"
    );
    Ok(text)
}

pub fn render_defaults() -> Result<String> {
    let (mut runtime, method) = connect()?;
    render(&mut runtime, method)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    #[ignore = "manual timing, requires a pinned setup provider"]
    fn provider_overhead() -> Result<()> {
        let mut starts = vec![];
        let mut calls = vec![];
        let mut stops = vec![];
        for _ in 0..25 {
            let start = Instant::now();
            let (mut runtime, method) = connect()?;
            starts.push(start.elapsed());
            for _ in 0..40 {
                let start = Instant::now();
                render(&mut runtime, method)?;
                calls.push(start.elapsed());
            }
            let start = Instant::now();
            drop(runtime);
            stops.push(start.elapsed());
        }
        for (label, mut samples) in [
            ("spawn+verify+bind", starts),
            ("render+check", calls),
            ("drop", stops),
        ] {
            samples.sort();
            eprintln!(
                "{label} n={} median={:?} p95={:?}",
                samples.len(),
                samples[samples.len() / 2],
                samples[samples.len() * 95 / 100]
            );
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn stalled_handshake_is_reaped() {
    use std::{fs, os::unix::fs::PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("stall");
    fs::write(
        &script,
        "#!/bin/sh\necho $$ > \"$0.pid\"\nexec /bin/sleep 30\n",
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    let pin = prebind_lite::digest(&script).unwrap();
    let Err(error) = Runtime::spawn(&script, &pin, Duration::from_millis(500)) else {
        panic!("stalled provider unexpectedly connected");
    };
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    let pid = fs::read_to_string(script.with_extension("pid")).unwrap();
    assert!(!Path::new("/proc").join(pid.trim()).exists());
}
