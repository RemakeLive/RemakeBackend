//! The official executable runs from an immutable operator-owned directory.
//! The SDK defines both framing limits and canonical provider events.
use super::{Code, Infallible, Output, ResultBox, Source, Value, json, send};
use ring::signature;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tiktools_provider_api::{
    ClientEvent, ConnectRequest, ProviderError,
    events::{CanonicalLiveEvent as Event, ProviderEvent},
    frame::{self, Frame, Request},
};
use tokio::process::{Child, ChildStdout, Command};

const BINARY: &str = "tiktools-provider-tiktok";
const ID: &str = "org.remakelive.tiktok";
// RemakeLive/TikTools-app providers.lock, TikTok 1.0.7 linux-x86_64.
const MANIFEST: &str = "2079828e02f35578da2ffb10975f32aae839c8fe1116d13701d6f7cd05e37659";
const KEY: &str = "ba55dbcf6ad8f932bf9ec414a19a6af465b8fccda1d85da8780a4bf88c5e04bd";

pub fn verify() -> ResultBox<()> {
    verify_dir(&directory()?)
}

fn directory() -> std::io::Result<PathBuf> {
    let mut path = std::env::current_exe()?;
    path.set_file_name("providers");
    Ok(path.join(ID))
}

fn verify_dir(dir: &Path) -> ResultBox<()> {
    let asset = |file: &str, limit| -> ResultBox<Vec<u8>> {
        let path = dir.join(file);
        if !path.symlink_metadata()?.is_file() {
            return Err("expected regular provider asset".into());
        }
        crate::read_bounded(std::fs::File::open(path)?, limit)
    };
    let bytes = asset("provider.json", 65536)?;
    let signature = asset("provider.sig", 64)?;
    if crate::checksum(&bytes) != MANIFEST
        || signature::UnparsedPublicKey::new(&signature::ED25519, hex::decode(KEY)?)
            .verify(&bytes, &signature)
            .is_err()
    {
        return Err("unexpected provider manifest".into());
    }
    let manifest: Value = serde_json::from_slice(&bytes)?;
    if manifest["id"] != ID
        || manifest["protocol"] != frame::PROTOCOL
        || manifest["executable"] != BINARY
        || manifest["sha256"] != crate::checksum(&asset(BINARY, 64 * 1024 * 1024)?)
    {
        return Err("unexpected provider release".into());
    }
    Ok(())
}

pub(super) struct Connection {
    // Keep stdin open until this stream ends. Kill on cancellation, including
    // a dropped HTTP request before the initial upstream handshake finishes.
    _child: Child,
    stdout: ChildStdout,
    streakable: HashSet<String>,
}

fn launch(directory: &Path) -> std::io::Result<Child> {
    Command::new(directory.join(BINARY))
        .current_dir(directory)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

pub(super) async fn open(handle: &str) -> Result<(String, Source), Code> {
    let child = directory()
        .and_then(|path| launch(&path))
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    connect(child, handle).await
}

async fn connect(mut child: Child, handle: &str) -> Result<(String, Source), Code> {
    let mut stdout = child.stdout.take().ok_or(Code::BAD_GATEWAY)?;
    if !matches!(frame::read(&mut stdout).await,
        Ok(Frame::Hello { id, protocol: frame::PROTOCOL }) if id == ID)
    {
        return Err(Code::BAD_GATEWAY);
    }
    let request = Request::Connect {
        request: ConnectRequest {
            unique_id: handle.to_owned(),
            session_cookie: String::new(),
            room_id: None,
        },
    };
    frame::write(child.stdin.as_mut().ok_or(Code::BAD_GATEWAY)?, &request)
        .await
        .map_err(|_| Code::BAD_GATEWAY)?;
    match frame::read(&mut stdout).await {
        Ok(Frame::Connected {
            info,
            verified_creator,
            streakable,
        }) if info.unique_id.eq_ignore_ascii_case(handle)
            && verified_creator
                .as_deref()
                .is_none_or(|id| id.eq_ignore_ascii_case(handle))
            && info.room_id.parse::<u64>().is_ok_and(|id| id != 0)
            && info.room_id.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Ok((
                info.room_id,
                Source::Provider(Box::new(Connection {
                    _child: child,
                    stdout,
                    streakable: streakable.into_iter().collect(),
                })),
            ))
        }
        Ok(Frame::Failure { error }) => Err(upstream_status(error)),
        _ => Err(Code::BAD_GATEWAY),
    }
}

fn upstream_status(error: ProviderError) -> Code {
    match error {
        ProviderError::CreatorNotFound | ProviderError::CreatorOffline => Code::NOT_FOUND,
        ProviderError::RateLimited { .. } => Code::TOO_MANY_REQUESTS,
        ProviderError::EmptySession
        | ProviderError::SessionExpired
        | ProviderError::ChallengeRequired => Code::FAILED_DEPENDENCY,
        _ => Code::BAD_GATEWAY,
    }
}

impl Connection {
    pub(super) async fn read(mut self, tx: &Output) -> Result<Infallible, &'static str> {
        let mut window = Instant::now();
        let mut events = 0;
        loop {
            let item = match frame::read(&mut self.stdout).await {
                Ok(Frame::Event { event }) => match *event {
                    ClientEvent::Event(item) => item,
                    ClientEvent::Disconnected { .. } => return Err("disconnected"),
                    _ => return Err("interrupted"),
                },
                Ok(Frame::Gap { .. }) => return Err("gap"),
                _ => return Err("provider"),
            };
            // Rate-limit the whole stream, including unsupported provider topics.
            if window.elapsed() >= Duration::from_secs(1) {
                window = Instant::now();
                events = 0;
            }
            events += 1;
            if events > 256 {
                return Err("limited");
            }
            if let Some(event) = project(item, &self.streakable) {
                send(tx, json!({"type":"event","event":event})).await?;
            }
        }
    }
}

fn text(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect()
}

fn project(item: ProviderEvent, streakable: &HashSet<String>) -> Option<Value> {
    if item.is_history() || item.msg_id() == 0 {
        return None;
    }
    let mut event = match &item.base {
        Event::Chat(chat) => json!({"type":"chat","comment":text(&chat.comment, 512)}),
        Event::Gift(gift) => {
            let enriched = item.gift.as_ref();
            let name = enriched
                .map(|meta| &meta.name)
                .filter(|name| !name.is_empty())
                .unwrap_or(&gift.gift_name);
            json!({"type":"gift","giftName":text(name, 128),
                "repeatCount":gift.repeat_count.clamp(1, u32::MAX as u64),
                "streakable":enriched.is_some_and(|meta| meta.streakable)
                    || streakable.contains(&gift.gift_id.to_string()),
                "repeatEnd":gift.repeat_end})
        }
        Event::Social(social) if matches!(social.action, 1 | 3) => {
            json!({"type":"social","action":social.action})
        }
        Event::Like(like) => json!({"type":"like","likeCount":like.count}),
        Event::Member(_) => json!({"type":"member"}),
        Event::RoomUser(room) => {
            json!({"type":"roomUser","viewerCount":room.total,"totalUser":room.total_user})
        }
        _ => return None,
    };
    event["msgId"] = json!(item.msg_id().to_string());
    event["isHistory"] = json!(false);
    if let Some(user) = item.user() {
        event["user"] = json!({
            "uniqueId":text(&user.unique_id, 64),
            "nickname":text(&user.nickname, 128),
        });
    }
    Some(event)
}

#[cfg(test)]
mod tests;
