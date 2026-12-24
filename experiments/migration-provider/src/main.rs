#![forbid(unsafe_code)]

// Cargo runs the build script in crates/cloud-api. Keep paths fixed and use
// SQLx's real expansion, including include_str!, checksums and no-transaction flags.
#[prebind::exports(name = "cloud_migrations", version = 1, api = Migrations)]
pub mod migrations {
    #[prebind::export]
    pub fn expand() -> prebind::Result<String> {
        let config = sqlx_core::config::Config::try_from_path_or_default("sqlx.toml".into())
            .map_err(std::io::Error::other)?;
        sqlx_macros_core::migrate::expand_with_path(
            &config,
            std::path::Path::new("../../migrations"),
        )
        .map(|tokens| tokens.to_string())
        .map_err(|error| std::io::Error::other(error.to_string()))
    }
}

fn main() -> prebind::Result<()> {
    prebind::serve(migrations::MigrationsService(
        migrations::MigrationsProvider,
    ))
}
