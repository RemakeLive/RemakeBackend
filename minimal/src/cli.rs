use super::*;
use ring::rand::{SecureRandom, SystemRandom};
use std::io::IsTerminal;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    config: Config,
    token: Option<String>,
    backup: Option<Backup>,
    #[cfg(feature = "hosted")]
    credentials: Option<hosted::Credentials>,
}

fn secret() -> ResultBox<String> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "randomness unavailable")?;
    Ok(hex::encode(bytes))
}
fn machine_output() -> ResultBox<()> {
    if std::io::stdout().is_terminal() {
        return Err("redirect to private output".into());
    }
    Ok(())
}

pub async fn run() -> ResultBox<()> {
    let argv: Vec<_> = std::env::args().skip(1).collect();
    let mut args = argv.into_iter();
    let command = args.next().unwrap_or_default();
    match (command.as_str(), args.len()) {
        #[cfg(feature = "tiktok-live")]
        ("verify-tiktok", 0) => {
            live::verify()?;
            println!("verified pinned TikTok LIVE provider");
            return Ok(());
        }
        ("help" | "--help" | "-h", 0) => {
            println!(
                "minimal-cloud ({})\n  config local|hosted > PRIVATE.json\n  init DIR local|hosted < PRIVATE.json\n  init DIR                     private automation only\n  status DIR\n  check|migrate|serve DIR < PRIVATE.json\n  user-add DIR                 hosted JSON {{config,credentials}}\n  backup-export DIR            JSON {{config,token?}} > BACKUP.json\n  backup-import DIR            JSON {{config,token?,backup}}\n  review DIR < REVIEWS.json\n  verify DIR SHA256 FILE < PRIVATE.json\n  schema\nHosted libSQL: replace DIR with --remote and supply hosted config with remote.url and remote.token. Run init --remote hosted, then migrate --remote.\nKeep keys and passwords off argv. Use umask 077.",
                storage::ENGINE
            );
            return Ok(());
        }
        ("config", 1) => {
            machine_output()?;
            let value = match args.next().as_deref() {
                Some("local") => serde_json::json!({"mode":"local","recovery_key":secret()?}),
                #[cfg(feature = "hosted")]
                Some("hosted") => {
                    serde_json::json!({"mode":"hosted","recovery_key":secret()?,"secret":secret()?})
                }
                _ => return Err("unavailable profile".into()),
            };
            println!("{value}");
            return Ok(());
        }
        ("schema", 0)
        | ("init", 1..=2)
        | ("verify", 3)
        | (
            "backup-export" | "backup-import" | "serve" | "check" | "migrate" | "status" | "review"
            | "user-add",
            1,
        ) => {}
        _ => return Err("invalid arguments".into()),
    }
    if command == "schema" {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "backup":schemars::schema_for!(Backup),
                "catalog":schemars::schema_for!(Listing),
                "document":schemars::schema_for!(Document),
                "issued_overlay_token":schemars::schema_for!(relay::IssuedToken),
                "overlay_event":schemars::schema_for!(relay::OverlayEvent),
                "overlay_token_info":schemars::schema_for!(relay::TokenInfo),
                "overlay_token_request":schemars::schema_for!(relay::TokenRequest),
                "restore":schemars::schema_for!(Restore),
                "write":schemars::schema_for!(Write),
                "record":schemars::schema_for!(Record)
            }))?
        );
        return Ok(());
    }
    let dir = args.next().ok_or("expected store directory")?;
    let root = std::path::Path::new(&dir);
    let network = dir == "--remote";
    if network && !cfg!(feature = "hosted") {
        return Err("hosted build required".into());
    }
    if command == "status" && !network {
        let version = storage::version(root)?;
        println!(
            "{}",
            serde_json::json!({"version":version,"target":storage::TARGET,"pending":version<storage::TARGET})
        );
        return Ok(());
    }
    if !network && command == "init" && args.len() == 0 {
        storage::init(root, "automation").await?;
        let db = storage::open(root, Some("automation"), true).await?;
        storage::finish(&db, Some(storage::BASE)).await?;
        return Ok(());
    }
    if std::io::stdin().is_terminal() {
        return Err("pipe private JSON".into());
    }
    let input = read_bounded(std::io::stdin(), 1024 * 1024)?;
    if command == "review" {
        let (mut db, mut set) = if network {
            #[cfg(feature = "hosted")]
            {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Input {
                    config: Config,
                    reviews: Vec<Review>,
                }
                let Input { config, reviews } = serde_json::from_slice(&input)?;
                let (db, _) = open_store(root, &config, "review").await?;
                (
                    db,
                    ReviewSet {
                        publishers: config.publishers,
                        reviews,
                    },
                )
            }
            #[cfg(not(feature = "hosted"))]
            return Err("hosted build required".into());
        } else {
            (
                storage::open(root, None, false).await?,
                serde_json::from_slice::<ReviewSet>(&input)?,
            )
        };
        approved(&set.reviews, &set.publishers)?;
        set.reviews.retain(|r| r.approved);
        let bytes = serde_json::to_vec(&set.reviews)?;
        storage::replace_catalog(&mut db, &bytes).await?;
        println!("{}", checksum(&bytes));
        return Ok(());
    }
    let op: Option<Operation> = matches!(
        command.as_str(),
        "backup-export" | "backup-import" | "user-add"
    )
    .then(|| serde_json::from_slice(&input))
    .transpose()?;
    let (config, token, backup);
    #[cfg(feature = "hosted")]
    let credentials;
    if let Some(request) = op {
        (config, token, backup) = (request.config, request.token, request.backup);
        #[cfg(feature = "hosted")]
        {
            credentials = request.credentials;
        }
    } else {
        (config, token, backup) = (serde_json::from_slice::<Config>(&input)?, None, None);
        #[cfg(feature = "hosted")]
        {
            credentials = None;
        }
    }
    if (command == "backup-import") != backup.is_some()
        || (command == "user-add" && token.is_some())
    {
        return Err("invalid input".into());
    }
    #[cfg(feature = "hosted")]
    if (command == "user-add") != credentials.is_some() {
        return Err("invalid credentials".into());
    }
    let binding = config.binding()?;
    let host = config.public_host();
    let _ = WebPolicy::from_config(&config)?;
    let _ = live_relay_origin(&config)?;
    if command == "init" {
        let mode = args.next().ok_or("profile required")?;
        if !matches!(mode.as_str(), "local" | "hosted") || !binding.starts_with(&format!("{mode}:"))
        {
            return Err("profile mismatch".into());
        }
        if !network {
            #[cfg(feature = "hosted")]
            if matches!(&config.profile,Profile::Hosted(h) if h.remote.is_some()) {
                return Err("expected remote target".into());
            }
            storage::init(root, &binding).await?;
        }
    }
    let migrate = matches!(command.as_str(), "init" | "migrate");
    let (mut db, version) = open_store(root, &config, &command).await?;
    let pending = version < storage::TARGET;
    #[cfg(feature = "hosted")]
    let auth_pending = version == storage::BASE;
    if command == "status" || (network && command == "init") {
        println!(
            "{}",
            serde_json::json!({"version":version,"target":storage::TARGET,"pending":pending})
        );
        return Ok(());
    }
    let web = WebPolicy::from_config(&config)?;
    let live = live_relay_origin(&config)?;
    let identity = match config.profile {
        Profile::Private { recovery_key, .. } => {
            Identity::Local(Account::bound("local".into(), &recovery_key))
        }
        Profile::Automation { accounts } => {
            Identity::Automation(Store::new(accounts).ok_or("invalid accounts")?)
        }
        #[cfg(feature = "hosted")]
        Profile::Hosted(mut h) => {
            if command != "serve" {
                h.membership.beta = None;
            }
            let auth =
                hosted::Hosted::open(root, &db, &h, &binding, auth_pending, config.web_dev).await?;
            if pending && let Some(key) = &auth.binding {
                remote::migrate(&db, key, false).await?;
            }
            if let Some(input) = credentials {
                println!("{}", auth.provision(input).await?);
                return Ok(());
            }
            Identity::Hosted(Arc::new(auth))
        }
    };
    storage::finish(&db, (pending && !network).then_some(version)).await?;
    // Backup envelopes contain documents only. A fresh destination may not
    // have the operator's pinned catalog until after restoration.
    let catalog = if matches!(command.as_str(), "serve" | "check" | "verify") {
        load_catalog(
            &mut db,
            config.catalog_sha256.as_deref(),
            &config.publishers,
        )
        .await?
    } else {
        Vec::new()
    };
    if command == "user-add" {
        return Err("hosted required".into());
    }
    if migrate || command == "check" {
        println!(
            "{0} schema {1} ready",
            if network {
                "libsql-remote"
            } else {
                storage::ENGINE
            },
            storage::TARGET
        );
        return Ok(());
    }
    if command == "verify" {
        let hash = args.next().ok_or("expected digest")?;
        let listing = catalog
            .iter()
            .find(|l| l.review.release.sha256 == hash)
            .ok_or("unapproved digest")?;
        let file = std::fs::File::open(args.next().ok_or("expected local file")?)?;
        if !file.metadata()?.is_file() || !listing.matches(&read_bounded(file, 64 * 1024 * 1024)?) {
            return Err("invalid artifact".into());
        }
        println!("verified local bytes");
        return Ok(());
    }
    let app = App {
        db: Arc::new(Mutex::new(db)),
        store: Arc::new(identity),
        catalog: Arc::new(catalog),
        pin: config.catalog_sha256,
        relay: relay::Relay::new(),
        live_relay_origin: live,
    };
    if command == "serve" {
        return serve(app, config.port, host, web).await;
    }
    let mut headers = axum::http::HeaderMap::new();
    if let Some(t) = token {
        headers.insert(header::AUTHORIZATION, format!("Bearer {t}").parse()?);
    }
    let (account, _) = app
        .store
        .account(&headers)
        .await
        .map_err(|_| "unauthorized")?;
    let account = Extension(account);
    if let Some(b) = backup {
        import(State(app), account, Json(b))
            .await
            .map_err(|_| "restore refused")?;
        println!("restored");
    } else {
        machine_output()?;
        let Json(data) = export(State(app), account)
            .await
            .map_err(|_| "export unavailable")?;
        println!("{}", serde_json::to_string(&data)?);
    }
    Ok(())
}

async fn open_store(
    root: &std::path::Path,
    config: &Config,
    command: &str,
) -> ResultBox<(storage::Db, u32)> {
    let binding = config.binding()?;
    let network = root.as_os_str() == "--remote";
    #[cfg(feature = "hosted")]
    if let Profile::Hosted(h) = &config.profile
        && let Some(r) = &h.remote
    {
        if !network {
            return Err("expected remote target".into());
        }
        let key = r.binding(&binding);
        let db = r.connect().await?;
        if command == "init" {
            remote::migrate(&db, &key, true).await?;
        }
        let version = remote::version(db.conn(), &key).await?;
        if version < storage::TARGET && !matches!(command, "init" | "status" | "migrate") {
            return Err("pending remote migration".into());
        }
        return Ok((db, version));
    }
    if network {
        return Err("remote hosted profile required".into());
    }
    let db = storage::open(root, Some(&binding), matches!(command, "init" | "migrate")).await?;
    Ok((db, storage::version(root)?))
}
