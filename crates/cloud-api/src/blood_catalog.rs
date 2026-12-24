//! Synchronous, copying adapter. No application objects cross the C ABI.

unsafe extern "C" {
    fn blood_thread_enter() -> i32;
    fn blood_thread_leave();
    fn blood_last_trap_code() -> i32;
    fn catalog_order(
        data: *const u8,
        bytes: usize,
        ends: *const u64,
        count: usize,
        out: *mut u64,
        capacity: usize,
    ) -> i32;
    fn catalog_locale(data: *const u8, bytes: usize, ends: *const u64, count: usize) -> i64;
    fn catalog_latest(data: *const u8, bytes: usize, ends: *const u64, count: usize) -> i64;
    #[cfg(test)]
    fn catalog_ping() -> i32;
}

struct Batch {
    data: Vec<u8>,
    ends: Vec<u64>,
}

impl Batch {
    fn new<'a>(keys: impl Iterator<Item = &'a str>) -> Self {
        let mut data = Vec::new();
        let mut ends = Vec::with_capacity(keys.size_hint().0);
        for key in keys {
            data.extend_from_slice(key.as_bytes());
            ends.push(data.len() as u64);
        }
        Self { data, ends }
    }

    fn select(
        &self,
        f: unsafe extern "C" fn(*const u8, usize, *const u64, usize) -> i64,
    ) -> Option<i64> {
        // SAFETY: buffers are immutable and live for the synchronous call.
        call(|| unsafe {
            f(
                self.data.as_ptr(),
                self.data.len(),
                self.ends.as_ptr(),
                self.ends.len(),
            )
        })
    }

    fn order(&self) -> Option<Vec<u64>> {
        let mut indices = vec![u64::MAX; self.ends.len()];
        // SAFETY: separate, exclusively owned output. Lengths are element counts.
        let status = call(|| unsafe {
            catalog_order(
                self.data.as_ptr(),
                self.data.len(),
                self.ends.as_ptr(),
                self.ends.len(),
                indices.as_mut_ptr(),
                indices.len(),
            )
        })?;
        if status != 1 {
            return None;
        }
        let mut seen = vec![false; indices.len()];
        for &i in &indices {
            if std::mem::replace(seen.get_mut(i as usize)?, true) {
                return None;
            }
        }
        Some(indices)
    }
}

fn call<T>(invoke: impl FnOnce() -> T) -> Option<T> {
    // SAFETY: no await, re-entry or callbacks. Read the thread-local trap
    // immediately, before leaving. A zero result alone can also mean success.
    unsafe {
        if blood_thread_enter() != 0 {
            return None;
        }
        let result = invoke();
        let trap = blood_last_trap_code();
        blood_thread_leave();
        (trap == 0).then_some(result)
    }
}

fn fallback() {
    #[cfg(test)]
    panic!("unexpected Blood fallback");
    #[cfg(not(test))]
    tracing::warn!("Blood catalog ABI failed, using Rust");
}

pub(super) fn sort<T>(rows: &mut [T], key: impl Fn(&T) -> &str) {
    if rows.len() < 2 {
        return;
    }
    if let Some(indices) = Batch::new(rows.iter().map(&key)).order() {
        // Convert destination -> source into source -> destination, then
        // resolve cycles without cloning JSON rows or losing duplicate keys.
        let mut dest = vec![0; rows.len()];
        for (to, from) in indices.into_iter().enumerate() {
            dest[from as usize] = to;
        }
        for i in 0..rows.len() {
            while dest[i] != i {
                let j = dest[i];
                rows.swap(i, j);
                dest.swap(i, j);
            }
        }
    } else {
        fallback();
        rows.sort_by(|a, b| {
            semver::Version::parse(key(b))
                .ok()
                .cmp(&semver::Version::parse(key(a)).ok())
        });
    }
}

pub(super) fn latest<'a>(versions: &[&'a str]) -> Result<Option<&'a str>, ()> {
    match Batch::new(versions.iter().copied()).select(catalog_latest) {
        Some(-1) => Err(()),
        Some(0) => Ok(None),
        Some(n) if n > 0 && n as usize <= versions.len() => Ok(Some(versions[n as usize - 1])),
        _ => {
            fallback();
            let mut best = None;
            for &text in versions {
                let v = semver::Version::parse(text).map_err(|_| ())?;
                if v.pre.is_empty() && best.as_ref().is_none_or(|(old, _)| &v > old) {
                    best = Some((v, text));
                }
            }
            Ok(best.map(|(_, text)| text))
        }
    }
}

pub(super) fn locale(map: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    let strings: Vec<_> = map
        .iter()
        .filter_map(|(k, v)| Some((k.as_str(), v.as_str()?)))
        .collect();
    if strings.is_empty() {
        return None;
    }
    match Batch::new(strings.iter().map(|p| p.0)).select(catalog_locale) {
        Some(n) if n > 0 && n as usize <= strings.len() => Some(strings[n as usize - 1].1),
        _ => {
            fallback();
            strings
                .into_iter()
                .min_by_key(|&(key, _)| (key != "en", key))
                .map(|p| p.1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rust_order(rows: &mut [(usize, &str)]) {
        rows.sort_by(|a, b| {
            semver::Version::parse(b.1)
                .ok()
                .cmp(&semver::Version::parse(a.1).ok())
        });
    }

    #[test]
    fn matches_rust_including_ties_builds_and_invalid_input() {
        let versions = [
            "",
            "bad",
            "1.0",
            "1.0.0",
            "1.0.0+00",
            "1.0.0+0",
            "1.0.0+2",
            "1.0.0+02",
            "1.0.0+10",
            "1.0.0+abc",
            "1.0.0-01",
            "1.0.0-rc.2",
            "1.0.0-rc.10",
            "1.0.0-rc.10+001",
            "1.0.0-💡",
            "1.0.0\0",
            "1.0.0",
            "18446744073709551615.0.0",
            "18446744073709551616.0.0",
            "0.0.0-1",
        ];
        for n in [0, 1, 2, 10, 20, 100, 1024] {
            let mut rows: Vec<_> = versions
                .iter()
                .copied()
                .cycle()
                .take(n)
                .enumerate()
                .collect();
            let mut expected = rows.clone();
            rust_order(&mut expected);
            sort(&mut rows, |r| r.1);
            assert_eq!(rows, expected);
        }
        for a in versions {
            for b in versions {
                let expected = [a, b].map(semver::Version::parse);
                let result = latest(&[a, b]);
                if expected.iter().any(Result::is_err) {
                    assert_eq!(result, Err(()));
                } else {
                    let stable = expected
                        .into_iter()
                        .flatten()
                        .filter(|v| v.pre.is_empty())
                        .max();
                    assert_eq!(
                        result.unwrap().map(str::to_owned),
                        stable.map(|v| v.to_string())
                    );
                }
            }
        }
        assert_eq!(latest(&[]), Ok(None));
    }

    #[test]
    fn locale_prefers_string_values_only() {
        for (doc, expected) in [
            (
                serde_json::json!({"en":null,"zz":"z","de":"d","é":"e"}),
                Some("d"),
            ),
            (serde_json::json!({"en":"","de":"d"}), Some("")),
            (serde_json::json!({"en":1}), None),
            (serde_json::json!({"":"empty","a":"a"}), Some("empty")),
        ] {
            assert_eq!(locale(doc.as_object().unwrap()), expected);
        }
    }

    #[test]
    fn independent_foreign_threads() {
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    for _ in 0..100 {
                        assert_eq!(latest(&["1.0.0", "2.0.0-rc"]), Ok(Some("1.0.0")));
                    }
                });
            }
        });
    }

    #[test]
    #[ignore = "timing probe, run explicitly with --ignored --nocapture"]
    fn measure_catalog() {
        use std::{hint::black_box, time::Instant};
        let keys: Vec<_> = (0..128)
            .map(|i| format!("1.{}.{}+{}", (i * 37) % 23, i % 11, i))
            .collect();
        let input: Vec<_> = keys.iter().map(String::as_str).enumerate().collect();
        for pair in 0..5 {
            for blood in [pair % 2 == 1, pair % 2 == 0] {
                let start = Instant::now();
                for _ in 0..500 {
                    let mut rows = input.clone();
                    if blood {
                        sort(&mut rows, |r| r.1);
                    } else {
                        rust_order(&mut rows);
                    }
                    black_box(rows);
                }
                println!("sort,{pair},{blood},{}", start.elapsed().as_nanos() / 500);
            }
            let start = Instant::now();
            for _ in 0..10000 {
                assert_eq!(call(|| unsafe { catalog_ping() }), Some(1));
            }
            println!("ping,{pair},true,{}", start.elapsed().as_nanos() / 10000);
        }
    }
}
