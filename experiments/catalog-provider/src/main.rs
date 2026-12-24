#![forbid(unsafe_code)]

// Only public version strings cross IPC, grouped by the caller. Return indices,
// never metadata, authority, installation decisions or replacement versions.
#[prebind::exports(name = "catalog_order", version = 1, api = Catalog)]
pub mod catalog {
    #[prebind::export]
    pub fn rank(groups: String) -> prebind::Result<String> {
        let versions: Vec<Vec<String>> = serde_json::from_str(&groups)?;
        let mut result = Vec::with_capacity(versions.len());
        for group in versions {
            let mut indices: Vec<_> = (0..group.len()).collect();
            indices
                .sort_by_cached_key(|&i| std::cmp::Reverse(semver::Version::parse(&group[i]).ok()));
            result.push(indices);
        }
        Ok(serde_json::to_string(&result)?)
    }
}

fn main() -> prebind::Result<()> {
    prebind::serve(catalog::CatalogService(catalog::CatalogProvider))
}
