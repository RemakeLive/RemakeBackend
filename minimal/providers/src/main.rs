//! Operator-only preview entry point. No daemon, autodetection or default ID.
#![forbid(unsafe_code)]
use std::{env, path::Path, process::ExitCode};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let [root, id, channel] = args.as_slice() else {
        eprintln!("usage: minimal-provider-host ABSOLUTE_REGISTRY_ROOT PROVIDER_ID CHANNEL");
        return ExitCode::FAILURE;
    };
    match minimal_provider_host::subscribe_once(Path::new(root), id, channel).await {
        Ok(batch) => {
            println!("{}", serde_json::to_string(&batch).unwrap());
            ExitCode::SUCCESS
        }
        Err(_) => {
            eprintln!("provider unavailable or preview failed");
            ExitCode::FAILURE
        }
    }
}
