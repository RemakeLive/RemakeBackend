//! Page sizing only. Queries and their authorization stay in the callers.

#[cfg(feature = "clever-pagination")]
mod ffi {
    include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
}

pub fn notification_limit(limit: Option<i64>) -> i64 {
    #[cfg(feature = "clever-pagination")]
    {
        // All nonpositive values map to the lower bound. The generated
        // scalar ABI accepts every bool and u64, with a proven result <= 100.
        let value = limit.unwrap_or_default().max(0) as u64;
        // SAFETY: no pointer arguments, generated bindings and C share one source.
        unsafe { ffi::notification_limit(limit.is_some(), value) as i64 }
    }
    #[cfg(not(feature = "clever-pagination"))]
    {
        limit.unwrap_or(50).clamp(1, 100)
    }
}

pub fn review_scan(limit: i64) -> u64 {
    #[cfg(feature = "clever-pagination")]
    {
        // SAFETY: generated scalar ABI accepts every u64. Negative limits
        // and zero have the same clamped scan size.
        unsafe { ffi::review_scan(limit.max(0) as u64) }
    }
    #[cfg(not(feature = "clever-pagination"))]
    {
        limit.saturating_mul(8).clamp(1, 500) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_original_page_rules() {
        assert_eq!(notification_limit(None), 50);
        for n in (-65536_i64..=65536).chain([
            i64::MIN,
            i64::MIN / 8 - 1,
            i64::MIN / 8,
            i64::MAX / 8,
            i64::MAX / 8 + 1,
            i64::MAX,
        ]) {
            assert_eq!(notification_limit(Some(n)), n.clamp(1, 100), "{n}");
            assert_eq!(
                review_scan(n),
                n.saturating_mul(8).clamp(1, 500) as u64,
                "{n}"
            );
        }
    }
}
