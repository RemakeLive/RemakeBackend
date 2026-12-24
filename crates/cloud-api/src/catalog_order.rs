//! Presentation ordering only. No query text, keys, row identifiers, database
//! handles or publisher decisions are sent to the optional provider.
use std::cmp::Reverse;

pub async fn ordered<'a, T: Sync>(
    ids: &[String],
    rows: &'a [T],
    id: fn(&T) -> &str,
    version: fn(&T) -> &str,
) -> Vec<Vec<&'a T>> {
    let mut groups: Vec<Vec<_>> = ids
        .iter()
        .map(|name| rows.iter().filter(|row| id(row) == name).collect())
        .collect();
    #[cfg(feature = "prebind-catalog")]
    if let Some(indices) = remote::permutations(&groups, version).await {
        return groups
            .into_iter()
            .zip(indices)
            .map(|(group, order)| order.into_iter().map(|i| group[i]).collect())
            .collect();
    }
    // A failed, overloaded or oversized presentation job is safe to compute
    // locally. Preserve stable tie order and invalid versions last.
    for group in &mut groups {
        group.sort_by_key(|row| Reverse(semver::Version::parse(version(row)).ok()));
    }
    groups
}

#[cfg(feature = "prebind-catalog")]
mod remote {
    use prebind_lite::{codec::Wire, Runtime};
    use std::{env, io, path::Path, time::Duration};
    use tokio::sync::Semaphore;

    const CONTRACT: &str = r#"{"name":"catalog_order","version":1,"methods":[{"name":"rank","params":[{"name":"groups","ty":{"kind":"string"}}],"output":{"kind":"string"}}]}"#;
    static SLOTS: Semaphore = Semaphore::const_new(2);

    fn connect() -> io::Result<(Runtime, u32)> {
        let path = env::var_os("REMAKE_CATALOG_PROVIDER").ok_or(io::ErrorKind::NotFound)?;
        let pin = option_env!("REMAKE_CATALOG_SHA256").ok_or(io::ErrorKind::PermissionDenied)?;
        if !Path::new(&path).is_absolute() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let names = env::vars_os()
            .map(|(k, _)| k.into_string().map_err(|_| io::ErrorKind::InvalidInput))
            .collect::<Result<Vec<_>, _>>()?;
        let keys = names.iter().map(String::as_str).collect::<Vec<_>>();
        let runtime =
            Runtime::spawn_excluding_env(Path::new(&path), pin, Duration::from_secs(2), &keys)?;
        let [method] = runtime.bind(CONTRACT, ["rank"])?;
        Ok((runtime, method))
    }

    fn rank(runtime: &mut Runtime, method: u32, input: &str) -> io::Result<Vec<Vec<usize>>> {
        let response: String = runtime.invoke(
            method,
            false,
            |w| {
                w.array(1)?;
                w.text(input)
            },
            Wire::decode,
        )?;
        Ok(serde_json::from_str(&response)?)
    }

    fn permutation(order: &[usize], n: usize) -> bool {
        if order.len() != n {
            return false;
        }
        let mut seen = vec![false; n];
        order
            .iter()
            .all(|&i| i < n && !std::mem::replace(&mut seen[i], true))
    }

    pub(super) async fn permutations<T: Sync>(
        groups: &[Vec<&T>],
        version: fn(&T) -> &str,
    ) -> Option<Vec<Vec<usize>>> {
        if groups.len() > 100
            || groups.iter().map(Vec::len).sum::<usize>() > 10000
            || !groups.iter().any(|g| g.len() > 1)
        {
            return None;
        }
        let permit = SLOTS.try_acquire().ok()?;
        let mut budget = 512 * 1024usize;
        let mut versions = Vec::with_capacity(groups.len());
        for group in groups {
            let mut values = Vec::with_capacity(group.len());
            for row in group {
                let text = version(row);
                budget = budget.checked_sub(text.len())?;
                values.push(text);
            }
            versions.push(values);
        }
        let input = serde_json::to_string(&versions).ok()?;
        if input.len() > 768 * 1024 {
            return None;
        }
        let indices = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let (mut runtime, method) = connect()?;
            rank(&mut runtime, method, &input)
        })
        .await
        .ok()?
        .ok()?;
        if groups.len() != indices.len()
            || !groups
                .iter()
                .zip(&indices)
                .all(|(g, order)| permutation(order, g.len()))
        {
            return None;
        }
        Some(indices)
    }

    #[test]
    fn rejects_malformed_order() {
        assert!(!permutation(&[0, 0], 2));
        assert!(!permutation(&[1], 1));
        assert!(!permutation(&[], 1));
        assert!(permutation(&[1, 0], 2));
    }

    #[tokio::test]
    async fn pinned_provider_preserves_stability_and_group_boundaries() {
        // A configured experiment must prove actual IPC, independently of fallback.
        if option_env!("REMAKE_CATALOG_SHA256").is_none()
            && env::var_os("REMAKE_CATALOG_PROVIDER").is_none()
        {
            return;
        }
        let rows = ["1.0.0", "broken", "2.0.0-beta", "1.0.0", "0.5.1"];
        let groups = vec![rows.iter().collect(), vec![], vec![&rows[4]]];
        assert_eq!(
            permutations(&groups, |s| *s).await.unwrap(),
            vec![vec![2, 0, 3, 4, 1], vec![], vec![0]]
        );
    }
}
