//! Line-delimited JSON signing sidecar for the Bun backend.
//!
//! Protocol (one JSON object per line, stdin -> stdout):
//! - `{"op":"pubkey"}` -> `{"keyId": "...", "fingerprint": "...", "publicKey": "..."}`
//! - `{"op":"sign","messageB64":"..."}` -> `{"signatureB64": "..."}`
//!
//! The key file is a `SigningKeyFile` JSON document (see
//! `tiktools-plugin-package`), selected with `SIGNER_KEY_FILE`. Errors are a
//! single JSON object on stderr and a non-zero exit at startup; per-request
//! errors answer `{"error": "..."}` on stdout so the caller can map them.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use tiktools_plugin_package::{KeyId, SigningKey};

fn main() {
    let path = match std::env::var("SIGNER_KEY_FILE") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => PathBuf::new(),
    };
    let key = if path.as_os_str().is_empty() {
        None
    } else {
        match SigningKey::load(&path) {
            Ok(k) => Some(k),
            Err(e) => {
                eprintln!("{}", json!({"error": e.to_string()}));
                std::process::exit(2);
            }
        }
    };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = handle(key.as_ref(), &line);
        if writeln!(stdout, "{response}").is_err() {
            break;
        }
        let _ = stdout.flush();
    }
}

fn handle(key: Option<&SigningKey>, line: &str) -> String {
    let request: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return json!({"error": format!("invalid json: {e}")}).to_string(),
    };
    match request.get("op").and_then(Value::as_str) {
        Some("generate") => {
            if std::env::var("SIGNER_ALLOW_GENERATE").as_deref() != Ok("1") {
                return json!({"error": "generation disabled (set SIGNER_ALLOW_GENERATE=1)"})
                    .to_string();
            }
            let key_id_raw = request
                .get("keyId")
                .and_then(Value::as_str)
                .unwrap_or("root-test");
            let key_id = match KeyId::parse(key_id_raw) {
                Ok(k) => k,
                Err(e) => return json!({"error": e.to_string()}).to_string(),
            };
            match SigningKey::generate(key_id, None) {
                Ok(generated) => match serde_json::from_slice::<Value>(&generated.to_json()) {
                    Ok(key_file) => json!({"keyFile": key_file}).to_string(),
                    Err(e) => json!({"error": e.to_string()}).to_string(),
                },
                Err(e) => json!({"error": e.to_string()}).to_string(),
            }
        }
        Some("pubkey") | Some("sign") if key.is_none() => {
            json!({"error": "SIGNER_KEY_FILE is not set"}).to_string()
        }
        Some("pubkey") => {
            let public = key.unwrap().public_key();
            match public.fingerprint() {
                Ok(fingerprint) => json!({
                    "keyId": public.key_id.to_string(),
                    "fingerprint": fingerprint.to_string(),
                    "publicKey": public.public_key,
                })
                .to_string(),
                Err(e) => json!({"error": e.to_string()}).to_string(),
            }
        }
        Some("sign") => {
            let message_b64 = request.get("messageB64").and_then(Value::as_str);
            match message_b64 {
                Some(m) => match STANDARD.decode(m) {
                    Ok(bytes) => {
                        json!({"signatureB64": STANDARD.encode(key.unwrap().sign(&bytes))})
                            .to_string()
                    }
                    Err(e) => json!({"error": format!("invalid messageB64: {e}")}).to_string(),
                },
                None => json!({"error": "messageB64 is required"}).to_string(),
            }
        }
        other => json!({"error": format!("unknown op `{}`", other.unwrap_or(""))}).to_string(),
    }
}
