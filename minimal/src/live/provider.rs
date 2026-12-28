//! The official executable runs from an immutable operator-owned directory.
//! The SDK defines both framing limits and canonical provider events.
use super::{Code, Infallible, MAX_OFFSET, Output, ResultBox, Source, Value, creator, json, send};
use ring::signature;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tiktools_provider_api::{
    ClientEvent, ConnectRequest, ProviderError,
    discovery::{DiscoveryFailureKind, LiveRoom},
    events::{CanonicalLiveEvent as Event, ProviderEvent},
    frame::{self, Frame, Request},
};
use tokio::process::{Child, ChildStdout, Command};

const BINARY: &str = "tiktools-provider-tiktok";
const ID: &str = "org.remakelive.tiktok";
// RemakeLive/remakelive-studio providers.lock, TikTok 1.0.8 linux-x86_64.
const MANIFEST: &str = "efa4dc3c4d01509f408938cf0ad4cefac66e95f0f340b6fcf84dd00142a44e92";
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

async fn request(message: Request) -> Result<(Child, ChildStdout, Frame), Code> {
    let mut child = directory()
        .and_then(|path| launch(&path))
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let mut stdout = child.stdout.take().ok_or(Code::BAD_GATEWAY)?;
    if !matches!(frame::read(&mut stdout).await,
        Ok(Frame::Hello { id, protocol: frame::PROTOCOL }) if id == ID)
    {
        return Err(Code::BAD_GATEWAY);
    }
    frame::write(child.stdin.as_mut().ok_or(Code::BAD_GATEWAY)?, &message)
        .await
        .map_err(|_| Code::BAD_GATEWAY)?;
    let reply = frame::read(&mut stdout)
        .await
        .map_err(|_| Code::BAD_GATEWAY)?;
    Ok((child, stdout, reply))
}

fn valid_id(room: &str) -> bool {
    room.len() <= 20
        && !room.starts_with('0')
        && room.bytes().all(|b| b.is_ascii_digit())
        && room.parse::<u64>().is_ok()
}

pub(super) async fn open(handle: &str) -> Result<(String, Source), Code> {
    let (child, stdout, reply) = request(Request::Connect {
        request: ConnectRequest {
            unique_id: handle.to_owned(),
            session_cookie: String::new(),
            room_id: None,
        },
    })
    .await?;
    match reply {
        Frame::Connected {
            info,
            verified_creator,
            streakable,
        } if info.unique_id.eq_ignore_ascii_case(handle)
            && verified_creator
                .as_deref()
                .is_none_or(|id| id.eq_ignore_ascii_case(handle))
            && valid_id(&info.room_id) =>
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
        Frame::Failure { error } => Err(upstream_status(error)),
        _ => Err(Code::BAD_GATEWAY),
    }
}

const PAGE_SIZE: usize = 20;

fn directory_rooms(reply: Frame) -> Result<Vec<LiveRoom>, Code> {
    match reply {
        Frame::Rooms { result: Ok(rooms) } => {
            let mut seen = HashSet::new();
            Ok(rooms
                .into_iter()
                .filter_map(|mut room| {
                    let id = creator(&room.unique_id, false).ok()?;
                    if !valid_id(&room.room_id) || !seen.insert(room.room_id.clone()) {
                        return None;
                    }
                    room.unique_id = id.to_owned();
                    room.nickname = text(&room.nickname, 128);
                    room.title = text(&room.title, 256);
                    room.viewers = room.viewers.min(u32::MAX as u64);
                    Some(room)
                })
                .take(PAGE_SIZE)
                .collect())
        }
        Frame::Rooms { result: Err(error) } => match error.kind {
            DiscoveryFailureKind::AuthRequired | DiscoveryFailureKind::Refused => Ok(Vec::new()),
            DiscoveryFailureKind::RateLimited => Err(Code::TOO_MANY_REQUESTS),
            DiscoveryFailureKind::HostUnavailable => Err(Code::SERVICE_UNAVAILABLE),
            _ => Err(Code::BAD_GATEWAY),
        },
        Frame::Failure { error } => public_failure(error),
        _ => Err(Code::BAD_GATEWAY),
    }
}

fn public_failure(error: ProviderError) -> Result<Vec<LiveRoom>, Code> {
    match upstream_status(error) {
        Code::FAILED_DEPENDENCY | Code::NOT_FOUND => Ok(Vec::new()),
        code => Err(code),
    }
}

fn direct_room(reply: Frame, handle: &str) -> Result<Vec<LiveRoom>, Code> {
    match reply {
        Frame::Room { room_id: Some(id) } if valid_id(&id) => Ok(vec![LiveRoom {
            unique_id: handle.to_owned(),
            room_id: id,
            nickname: String::new(),
            title: String::new(),
            viewers: 0,
        }]),
        Frame::Room { room_id: None } => Ok(Vec::new()),
        Frame::Failure { error } => public_failure(error),
        _ => Err(Code::BAD_GATEWAY),
    }
}

// The provider owns the guest session. An empty session selects its anonymous
// client. Keep the default browse term separate from the creator lookup.
fn guest_directory(keyword: &str, offset: usize) -> Request {
    Request::Browse {
        session_cookie: String::new(),
        keyword: if keyword.is_empty() { "live" } else { keyword }.to_owned(),
        offset,
    }
}

// The upstream page has 20 positions, but the SDK filters expired rooms.
// Only directory results can be paged. An exact handle lookup is terminal.
fn directory_next(rooms: &[LiveRoom], offset: usize) -> Option<usize> {
    (!rooms.is_empty())
        .then_some(offset + PAGE_SIZE)
        .filter(|next| *next <= MAX_OFFSET)
}

pub(super) async fn search(keyword: &str, offset: usize) -> Result<Value, Code> {
    let handle = creator(keyword, false).ok();
    let mut rooms = if keyword.starts_with('@') {
        Vec::new()
    } else {
        let reply = request(guest_directory(keyword, offset)).await?.2;
        directory_rooms(reply)?
    };
    let next = directory_next(&rooms, offset);
    // Public lookup is a separate read-only operation. Never open a feed,
    // retry a throttled search or use an account's credentials to browse.
    if rooms.is_empty()
        && offset == 0
        && let Some(id) = handle
    {
        let reply = request(Request::Lookup {
            creator: id.to_owned(),
        })
        .await?
        .2;
        rooms = direct_room(reply, id)?;
    }
    Ok(json!({"rooms":rooms, "nextOffset":next}))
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
