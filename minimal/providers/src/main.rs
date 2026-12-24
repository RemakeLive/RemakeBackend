//! Operator-only lookup entry point. No daemon, autodetection or default ID.
#![forbid(unsafe_code)]
use std::{env, path::Path, process::ExitCode};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let [root, id, creator] = args.as_slice() else {
        eprintln!("usage: minimal-provider-host ABSOLUTE_REGISTRY_ROOT PROVIDER_ID CREATOR");
        return ExitCode::FAILURE;
    };
    match minimal_provider_host::lookup(Path::new(root), id, creator).await {
        Ok(room) => {
            println!("{}", serde_json::to_string(&room).unwrap());
            ExitCode::SUCCESS
        }
        Err(_) => {
            eprintln!("provider unavailable or lookup failed");
            ExitCode::FAILURE
        }
    }
}
