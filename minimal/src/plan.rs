//! Hosted entitlements. Clients cannot write these fields via credentials or documents.
use super::{ResultBox, relay::ReplayLimit, unix_seconds};
use axum::http::StatusCode as Code;
use better_auth::{AuthHooks, User};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};

const BETA_EXPIRY: &str = "studio_beta_until";
const TRIAL_SECONDS: u64 = 30 * 24 * 60 * 60;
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

    fn enroll(self, user: &mut User, now: u64) -> bool {
        if !user.email_verified || user.additional_fields.contains_key(BETA_EXPIRY) {
            return false;
        }
        let Some(expiry) = self.expiry(now) else {
            return false;
        };
        user.additional_fields
            .insert(BETA_EXPIRY.into(), expiry.into());
        true
    }
}

// A new verified Google identity gets its grant in the signup transaction.
// Password registrations wait for a separate proof of mailbox ownership.
#[async_trait::async_trait]
impl AuthHooks for Beta {
    async fn before_user_create(&self, user: &mut User) -> better_auth::core::Result<()> {
        self.enroll(user, unix_seconds());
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

    pub fn grant_beta(&self, user: &mut User) -> bool {
        self.beta
            .is_some_and(|beta| beta.enroll(user, unix_seconds()))
    }

    // Returning Google users may predate enrollment. Better Auth stores an
    // empty map as SQL NULL, which Query::eq cannot compare. Guard this one
    // field in SQLite so simultaneous sign-ins cannot restart the trial.
    pub async fn enroll_verified(
        &self,
        db: &libsql::Connection,
        user: &mut User,
    ) -> Result<(), Code> {
        if !self.grant_beta(user) {
            return Ok(());
        }
        let expiry = user.additional_fields[BETA_EXPIRY]
            .as_i64()
            .ok_or(Code::SERVICE_UNAVAILABLE)?;
        let changed = db.execute(
            "UPDATE user SET additional_fields = json_set(coalesce(additional_fields, '{}'), ?1, ?2)
             WHERE id = ?3 AND email_verified = 1 AND json_type(additional_fields, ?1) IS NULL",
            (format!("$.{BETA_EXPIRY}"), expiry, user.id.clone()),
        ).await.map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if changed == 0 {
            // A concurrent enrollment won. Reload its exact grant before signing in.
            let mut rows = db
                .query(
                    "SELECT additional_fields FROM user WHERE id = ?1 AND email_verified = 1",
                    [user.id.clone()],
                )
                .await
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
            let row = rows
                .next()
                .await
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?
                .ok_or(Code::UNAUTHORIZED)?;
            let serialized = row
                .get::<String>(0)
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
            user.additional_fields =
                serde_json::from_str(&serialized).map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        }
        Ok(())
    }

    pub fn grant(&self, owner: &str, user: &User) -> Grant {
        let beta = user
            .additional_fields
            .get(BETA_EXPIRY)
            .filter(|_| user.email_verified)
            .and_then(Value::as_u64);
        Grant::resolve(unix_seconds(), beta, self.supporters.get(owner).copied())
    }

    pub fn status(&self, owner: &str, user: &User, email_verification_enabled: bool) -> Status {
        Status {
            grant: self.grant(owner, user),
            owner: owner.into(),
            email: user.email.clone(),
            email_verified: user.email_verified,
            email_verification_enabled,
            beta_available: !user.email_verified
                && !user.additional_fields.contains_key(BETA_EXPIRY)
                && self
                    .beta
                    .is_some_and(|beta| beta.expiry(unix_seconds()).is_some()),
        }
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
}

pub struct Status {
    grant: Grant,
    owner: String,
    email: String,
    email_verified: bool,
    email_verification_enabled: bool,
    beta_available: bool,
}

impl Status {
    pub fn history(&self) -> ReplayLimit {
        match self.grant {
            Grant::Free => ReplayLimit::FREE,
            Grant::Beta(_) | Grant::Supporter(_) => ReplayLimit::PRO,
        }
    }

    pub fn response(&self, has_password: bool, google_linked: bool) -> Value {
        let (plan, source, expires_at) = match self.grant {
            Grant::Free => ("free", "free", None),
            Grant::Beta(expiry) => ("pro", "beta", Some(expiry)),
            Grant::Supporter(expiry) => ("pro", "supporter", Some(expiry)),
        };
        json!({
            "owner": self.owner,
            "has_password":has_password,
            "google_linked":google_linked,
            "email": self.email,
            "email_verified": self.email_verified,
            "email_verification_enabled": self.email_verification_enabled,
            "beta_available": self.beta_available,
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

    fn member() -> User {
        User {
            id: "member".into(),
            name: "Member".into(),
            email: "member@example.invalid".into(),
            email_verified: false,
            image: None,
            additional_fields: Default::default(),
        }
    }

    #[test]
    fn only_verified_users_can_enroll_once_even_after_expiry() {
        let beta = Beta {
            start: 50,
            end: MAX_SECONDS - TRIAL_SECONDS,
        };
        let mut user = member();
        assert!(!beta.enroll(&mut user, 50));
        user.email_verified = true;
        assert!(beta.enroll(&mut user, 51));
        assert_eq!(user.additional_fields[BETA_EXPIRY], 51 + 30 * 86400_u64);
        assert!(!beta.enroll(&mut user, 52 + TRIAL_SECONDS));
        assert_eq!(user.additional_fields[BETA_EXPIRY], 51 + TRIAL_SECONDS);
    }

    #[tokio::test]
    async fn returning_google_account_can_enroll_once_without_losing_other_fields() {
        let policy = Policy {
            beta: Some(Beta {
                start: 1,
                end: MAX_SECONDS - TRIAL_SECONDS,
            }),
            ..Default::default()
        };
        let database = libsql::Builder::new_local(":memory:")
            .build()
            .await
            .unwrap();
        let db = database.connect().unwrap();
        db.execute("CREATE TABLE user(id TEXT PRIMARY KEY, email_verified INTEGER, additional_fields TEXT)", ()).await.unwrap();
        db.execute("INSERT INTO user VALUES('member', 1, NULL)", ())
            .await
            .unwrap();
        let mut user = member();
        user.email_verified = true;
        let mut stale = user.clone();
        policy.enroll_verified(&db, &mut user).await.unwrap();
        assert!(matches!(policy.grant("member", &user), Grant::Beta(_)));
        db.execute(
            r#"UPDATE user SET additional_fields = '{"studio_beta_until":1,"kept":true}'"#,
            (),
        )
        .await
        .unwrap();
        policy.enroll_verified(&db, &mut stale).await.unwrap();
        assert_eq!(policy.grant("member", &stale), Grant::Free);
        assert_eq!(stale.additional_fields["kept"], true);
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
