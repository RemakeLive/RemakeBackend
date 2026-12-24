use minimal_provider_host::lookup;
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
    assert!(lookup(root, "fixture", "sample").await.is_err());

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
    let bytes = manifest("live.discovery");
    let signature = key.sign(&bytes);
    assert!(registry.install(&bytes, &binary, &[0; 64], &pin).is_err());
    assert!(
        registry
            .install(&bytes, b"other", signature.as_ref(), &pin)
            .is_err()
    );
    let other = manifest("live.ingest");
    registry
        .install(&other, &binary, key.sign(&other).as_ref(), &pin)
        .unwrap();
    assert!(lookup(root, "fixture", "sample").await.is_err());
    registry.remove("fixture").unwrap();
    registry
        .install(&bytes, &binary, signature.as_ref(), &pin)
        .unwrap();
    assert_eq!(
        lookup(root, "fixture", "sample").await.unwrap().as_deref(),
        Some("synthetic")
    );
    let cli = std::process::Command::new(env!("CARGO_BIN_EXE_minimal-provider-host"))
        .arg(root)
        .args(["fixture", "sample"])
        .output()
        .unwrap();
    assert!(cli.status.success());
    assert_eq!(cli.stdout, b"\"synthetic\"\n");
    registry.set_enabled("fixture", false).unwrap();
    assert!(lookup(root, "fixture", "sample").await.is_err());
    registry.remove("fixture").unwrap();
    assert!(registry.list().unwrap().is_empty());
}
