use minimal_provider_host::subscribe_once;
use ring::{
    digest,
    signature::{Ed25519KeyPair, KeyPair},
};
use tiktools_provider_registry::{ProviderRegistry, current_target};

#[tokio::test]
async fn opt_in_signed_process_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let registry = ProviderRegistry::new(root, None);
    assert!(registry.list().unwrap().is_empty());
    assert!(subscribe_once(root, "fixture", "sample").await.is_err());

    assert!(
        std::process::Command::new(env!("CARGO"))
            .args(["build", "--locked", "--offline", "--example", "fixture"])
            .status()
            .unwrap()
            .success()
    );
    let binary = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target/debug/examples/fixture"),
    )
    .expect("build --example fixture first");
    let key = Ed25519KeyPair::from_pkcs8(
        Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
            .unwrap()
            .as_ref(),
    )
    .unwrap();
    let pin = key.public_key().as_ref().try_into().unwrap();
    let manifest = |cap: &str| {
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion":1,"id":"fixture","name":"Test only","version":"1.0.0",
            "protocol":1,"target":current_target(),"executable":"fixture",
            "sha256":hex::encode(digest::digest(&digest::SHA256,&binary)),
            "capabilities":[cap]
        }))
        .unwrap()
    };
    let bytes = manifest("live.ingest");
    let signature = key.sign(&bytes);
    assert!(registry.install(&bytes, &binary, &[0; 64], &pin).is_err());
    assert!(
        registry
            .install(&bytes, b"other", signature.as_ref(), &pin)
            .is_err()
    );
    let other = manifest("live.discovery");
    registry
        .install(&other, &binary, key.sign(&other).as_ref(), &pin)
        .unwrap();
    assert!(subscribe_once(root, "fixture", "sample").await.is_err());
    registry.remove("fixture").unwrap();
    registry
        .install(&bytes, &binary, signature.as_ref(), &pin)
        .unwrap();
    let batch = subscribe_once(root, "fixture", "sample").await.unwrap();
    assert_eq!(batch.messages.len(), 2);
    assert!(root.join("runtime/fixture/closed").is_file());
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_minimal-provider-host"))
        .arg(root)
        .args(["fixture", "sample"])
        .output()
        .unwrap();
    assert!(cli.status.success());
    let value: serde_json::Value = serde_json::from_slice(&cli.stdout).unwrap();
    assert_eq!(value["messages"][1]["event"]["payload"]["kind"], "follow");
    registry.set_enabled("fixture", false).unwrap();
    assert!(subscribe_once(root, "fixture", "sample").await.is_err());
    registry.remove("fixture").unwrap();
    assert!(registry.list().unwrap().is_empty());
}
