//! Hosted entitlements. Clients cannot write these fields via credentials or documents.
use super::{ResultBox, relay::ReplayLimit, unix_seconds};
use better_auth::{AuthHooks, User};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};

const BETA_EXPIRY: &str = "studio_beta_until";
const TRIAL_SECONDS: u64 = 90 * 24 * 60 * 60;
// Keep timestamps representable by browser clients, including the last beta grant.
const MAX_SECONDS: u64 = 253_402_300_799;

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Beta {
    start: u64,
    end: u64,
}

impl Beta {
    fn expiry(self, now: u64) -> Option<u64> {
        (self.start..self.end)
            .contains(&now)
            .then_some(now + TRIAL_SECONDS)
    }
}

// Better Auth writes the grant in the same transaction as the new account.
// Only public registrations install this hook. Sign-in never renews a trial.
#[async_trait::async_trait]
impl AuthHooks for Beta {
    async fn before_user_create(&self, user: &mut User) -> better_auth::core::Result<()> {
        if let Some(expiry) = self.expiry(unix_seconds()) {
            user.additional_fields
                .insert(BETA_EXPIRY.into(), expiry.into());
        }
        Ok(())
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub beta: Option<Beta>,
    #[serde(default)]
    supporters: BTreeMap<String, u64>,
}

impl Policy {
    pub fn validate(&self) -> ResultBox<()> {
        if let Some(beta) = self.beta
            && (beta.start >= beta.end || beta.end > MAX_SECONDS - TRIAL_SECONDS)
        {
            return Err("invalid beta enrollment window".into());
        }
        for (owner, expiry) in &self.supporters {
            if !owner.strip_prefix("u-").is_some_and(|id| {
                uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
            }) || !(1..=MAX_SECONDS).contains(expiry)
            {
                return Err("invalid supporter grant".into());
            }
        }
        Ok(())
    }

    pub fn hooks(&self) -> Vec<Arc<dyn AuthHooks>> {
        match self.beta {
            Some(beta) => vec![Arc::new(beta)],
            None => Vec::new(),
        }
    }

    pub fn grant(&self, owner: &str, user: &User) -> Grant {
        let beta = user
            .additional_fields
            .get(BETA_EXPIRY)
            .and_then(Value::as_u64);
        Grant::resolve(unix_seconds(), beta, self.supporters.get(owner).copied())
    }
}

#[derive(Debug, PartialEq)]
pub enum Grant {
    Free,
    Beta(u64),
    Supporter(u64),
}

impl Grant {
    fn resolve(now: u64, beta: Option<u64>, supporter: Option<u64>) -> Self {
        let active = |expiry: &u64| *expiry > now && *expiry <= MAX_SECONDS;
        match (beta.filter(active), supporter.filter(active)) {
            (Some(trial), Some(until)) if trial > until => Self::Beta(trial),
            (_, Some(until)) => Self::Supporter(until),
            (Some(trial), None) => Self::Beta(trial),
            _ => Self::Free,
        }
    }

    pub fn history(&self) -> ReplayLimit {
        match self {
            Self::Free => ReplayLimit::FREE,
            Self::Beta(_) | Self::Supporter(_) => ReplayLimit::PRO,
        }
    }

    pub fn response(&self) -> Value {
        let (plan, source, expires_at) = match self {
            Self::Free => ("free", "free", None),
            Self::Beta(expiry) => ("pro", "beta", Some(*expiry)),
            Self::Supporter(expiry) => ("pro", "supporter", Some(*expiry)),
        };
        json!({
            "plan": plan,
            "source": source,
            "expires_at": expires_at,
            "overlay_history_limits": { "free": ReplayLimit::FREE.0, "pro": ReplayLimit::PRO.0 }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enrollment_includes_start_but_excludes_end() {
        let beta = Beta {
            start: 50,
            end: 100,
        };
        assert_eq!(beta.expiry(49), None);
        assert_eq!(beta.expiry(50), Some(50 + TRIAL_SECONDS));
        assert_eq!(beta.expiry(99), Some(99 + TRIAL_SECONDS));
        assert_eq!(beta.expiry(100), None);
    }

    #[test]
    fn grants_choose_the_later_expiry_without_extending_it() {
        assert_eq!(Grant::resolve(5, Some(10), Some(8)), Grant::Beta(10));
        assert_eq!(Grant::resolve(5, Some(10), Some(10)), Grant::Supporter(10));
        assert_eq!(Grant::resolve(5, Some(10), Some(15)), Grant::Supporter(15));
        assert_eq!(Grant::resolve(10, Some(10), Some(8)), Grant::Free);
        assert_eq!(Grant::resolve(15, Some(10), Some(15)), Grant::Free);
    }
}
