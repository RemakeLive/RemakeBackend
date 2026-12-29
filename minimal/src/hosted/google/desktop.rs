//! The system browser presents a short-lived code. Only the desktop instance
//! that created the challenge can exchange it for a Better Auth session.
use super::*;
use subtle::ConstantTimeEq;

pub(super) struct Grant {
    pub(super) user_id: String,
    subject: String,
    challenge: String,
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// Only omission selects web login. Never fall back to returning a web bearer
// when the caller sent an invalid (including null) desktop challenge.
pub(super) fn challenge<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    let value = String::deserialize(input)?;
    if !lower_hex(&value, 64) {
        return Err(serde::de::Error::custom("invalid desktop challenge"));
    }
    Ok(Some(value))
}

pub(super) async fn finish_or_issue(
    h: &Hosted,
    user: User,
    subject: &str,
    challenge: Option<String>,
) -> Result<Json<Value>, Code> {
    let Some(challenge) = challenge else {
        return finish(h, user).await;
    };
    let provider = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    let code = provider.grants.issue(
        None,
        Grant {
            user_id: user.id,
            subject: subject.into(),
            challenge,
        },
    )?;
    Ok(Json(json!({"code": code, "email": user.email})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::hosted) struct Proof {
    code: String,
    verifier: String,
}

pub(in crate::hosted) async fn exchange(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Proof>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let provider = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    if headers.contains_key(header::ORIGIN) {
        return Err(Code::FORBIDDEN);
    }
    let input = authenticate_request(&h, &provider.redeem, headers, body).await?;
    if !lower_hex(&input.code, 32) || !lower_hex(&input.verifier, 64) {
        return Err(Code::UNAUTHORIZED);
    }
    let _gate = h.password.gate.read().await;
    let grant = provider.grants.take(&input.code, None)?;
    let digest = checksum(input.verifier.as_bytes());
    if !bool::from(digest.as_bytes().ct_eq(grant.challenge.as_bytes())) {
        return Err(Code::UNAUTHORIZED);
    }

    // Never create a missing account or attach an identity during redemption.
    let user = linked_user(h.auth.context(), &grant.subject)
        .await?
        .filter(|user| user.id == grant.user_id && user.email_verified)
        .ok_or(Code::UNAUTHORIZED)?;
    finish(&h, user).await
}
