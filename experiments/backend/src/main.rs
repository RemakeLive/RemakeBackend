//! Isolate SDK overhead from Cargo and the server. Run from the backend root.
use prebind_lite::{codec::Wire, Runtime};
use std::{
    env,
    path::Path,
    time::{Duration, Instant},
};

fn main() -> std::io::Result<()> {
    env::set_current_dir("crates/cloud-api")?;
    let names: Vec<_> = env::vars_os()
        .map(|(key, _)| key.into_string().unwrap())
        .collect();
    let exclusions: Vec<_> = names.iter().map(String::as_str).collect();
    let fixture = format!(
        "[[{}]]",
        (0..512)
            .map(|i| format!(r#""1.0.{i}""#))
            .collect::<Vec<_>>()
            .join(",")
    );
    let sorted = format!(
        "[[{}]]",
        (0..512)
            .rev()
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",")
    );
    println!("provider,trial,spawn_bind_us,first_us,reused_mean_us,drop_us,output_bytes");
    for (kind, method, contract) in [
        (
            "MIGRATION",
            "expand",
            r#"{"name":"cloud_migrations","version":1,"methods":[{"name":"expand","params":[],"output":{"kind":"string"}}]}"#,
        ),
        (
            "CATALOG",
            "rank",
            r#"{"name":"catalog_order","version":1,"methods":[{"name":"rank","params":[{"name":"groups","ty":{"kind":"string"}}],"output":{"kind":"string"}}]}"#,
        ),
    ] {
        let file = env::var(format!("REMAKE_{kind}_PROVIDER")).unwrap();
        let pin = env::var(format!("REMAKE_{kind}_SHA256")).unwrap();
        assert!(Path::new(&file).is_absolute());
        for i in 0..11 {
            let start = Instant::now();
            let mut rt = Runtime::spawn_excluding_env(
                Path::new(&file),
                &pin,
                Duration::from_secs(2),
                &exclusions,
            )?;
            let [id] = rt.bind(contract, [method])?;
            let bound = Instant::now();
            let mut call = || -> std::io::Result<String> {
                rt.invoke(
                    id,
                    false,
                    |w| {
                        if method == "expand" {
                            ().encode(w)
                        } else {
                            w.array(1)?;
                            w.text(&fixture)
                        }
                    },
                    Wire::decode,
                )
            };
            let result = call()?;
            let first = Instant::now();
            for _ in 0..20 {
                assert_eq!(result, call()?);
            }
            let done = Instant::now();
            drop(rt);
            let end = Instant::now();
            if method == "rank" {
                assert_eq!(result, sorted);
            } else {
                assert!(result.contains("Migrator"));
            }
            if i > 0 {
                println!(
                    "{kind},{i},{},{},{:.2},{},{}",
                    (bound - start).as_micros(),
                    (first - bound).as_micros(),
                    (done - first).as_secs_f64() * 50000.,
                    (end - done).as_micros(),
                    result.len()
                );
            }
        }
    }
    Ok(())
}
