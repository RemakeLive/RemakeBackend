//! Versioned configuration types and built-in defaults only. No environment or file access.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct DatabaseConfig {
    pub engine: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub data_dir: String,
    pub binary_dir: String,
    pub auto_start: bool,
    /// Must stay false: pgrust is only ever built by `remake-dev db install` / `db upgrade`.
    pub auto_build: bool,
    /// Isolated database used by integration tests and the only one `db reset` may touch.
    pub test_database: String,
}

impl Default for DatabaseConfig {
    fn default() -> Self {
        Self {
            engine: "pgrust".into(),
            host: "127.0.0.1".into(),
            port: 55432,
            database: "remake_dev".into(),
            username: "postgres".into(),
            data_dir: ".devtools/database/dev".into(),
            binary_dir: ".devtools/bin/pgrust".into(),
            auto_start: true,
            auto_build: false,
            test_database: "cloud_test".into(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct DevelopmentConfig {
    pub watch: bool,
    pub restart_on_change: bool,
    pub debounce_ms: u64,
}

impl Default for DevelopmentConfig {
    fn default() -> Self {
        Self {
            watch: true,
            restart_on_change: true,
            debounce_ms: 500,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct TestsConfig {
    pub parallel: bool,
    pub isolated_database: bool,
    pub timeout_seconds: u64,
}

impl Default for TestsConfig {
    fn default() -> Self {
        Self {
            parallel: true,
            isolated_database: true,
            timeout_seconds: 120,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ReportsConfig {
    pub directory: String,
    pub format: String,
}

impl Default for ReportsConfig {
    fn default() -> Self {
        Self {
            directory: ".devtools/reports".into(),
            format: "json".into(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct DevConfig {
    pub database: DatabaseConfig,
    pub development: DevelopmentConfig,
    pub tests: TestsConfig,
    pub reports: ReportsConfig,
}
