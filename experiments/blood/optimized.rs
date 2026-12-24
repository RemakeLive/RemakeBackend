#[cfg(test)]
mod blood_catalog;

#[test]
fn optimized() {
    use semver::Version;
    use std::{cmp::Reverse, hint::black_box, time::Instant};
    for n in [6, 128, 1024] {
        let keys: Vec<_> = (0..n)
            .map(|i| format!("1.{}.{}+{}", (i * 37) % 23, i % 11, i))
            .collect();
        let input: Vec<_> = keys.iter().map(String::as_str).enumerate().collect();
        let mut expected = input.clone();
        expected.sort_by(|a, b| Version::parse(b.1).ok().cmp(&Version::parse(a.1).ok()));
        for pair in 0..6 {
            let mut cases = ["rust", "cached", "blood"];
            cases.rotate_left(pair % 3);
            if pair % 2 == 1 {
                cases.reverse();
            }
            for case in cases {
                let run = || {
                    let mut rows = black_box(&input).clone();
                    match case {
                        "rust" => rows.sort_by(|a, b| {
                            Version::parse(b.1).ok().cmp(&Version::parse(a.1).ok())
                        }),
                        "cached" => rows.sort_by_cached_key(|a| Reverse(Version::parse(a.1).ok())),
                        _ => blood_catalog::sort(&mut rows, |r| r.1),
                    }
                    rows
                };
                assert_eq!(run(), expected);
                let iterations = 60_000 / n;
                let start = Instant::now();
                for _ in 0..iterations {
                    black_box(run());
                }
                let ns = start.elapsed().as_nanos() / iterations as u128;
                println!("\nbench,{n},{pair},{case},{ns}");
            }
        }
    }
}
