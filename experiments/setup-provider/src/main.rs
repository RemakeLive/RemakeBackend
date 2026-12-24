#![forbid(unsafe_code)]

#[path = "../../../crates/devtools-core/src/defaults.rs"]
mod defaults;

#[prebind::exports(name = "setup", version = 1, api = Setup)]
pub mod setup {
    #[prebind::export]
    pub fn render() -> prebind::Result<String> {
        toml::to_string_pretty(&crate::defaults::DevConfig::default())
            .map_err(std::io::Error::other)
    }
}

fn main() -> prebind::Result<()> {
    prebind::serve(setup::SetupService(setup::SetupProvider))
}
