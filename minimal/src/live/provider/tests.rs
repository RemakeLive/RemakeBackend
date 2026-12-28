use super::*;
use tiktools_provider_api::events::{
    ChatEvent, EventMetadata, EventUser, GiftEvent, LikeEvent, RoomUserEvent, SocialEvent,
};

fn item(base: Event) -> ProviderEvent {
    ProviderEvent {
        base,
        metadata: EventMetadata {
            method: "private metadata".into(),
            msg_id: u64::MAX,
            is_history: false,
        },
        gift: None,
    }
}

#[test]
fn searches_keep_only_distinct_public_live_handles_and_bound_fields() {
    let room = |handle: &str, id: &str| LiveRoom {
        unique_id: handle.to_owned(),
        room_id: id.to_owned(),
        nickname: "A\r\nB".into(),
        title: "a".repeat(512),
        viewers: u64::MAX,
    };
    let mut rows = vec![
        room("offline", "0"),
        room("bad", "1x"),
        room("https://invalid", "2"),
        room("@active", "123"),
        room("duplicate", "123"),
    ];
    rows.extend((1..40).map(|i| room(&format!("creator{i}"), &i.to_string())));
    let page = directory_rooms(Frame::Rooms { result: Ok(rows) }).unwrap();
    assert_eq!(page.len(), PAGE_SIZE);
    assert_eq!(page[0].unique_id, "active");
    assert_eq!(page[0].nickname, "AB");
    assert_eq!(page[0].title, "a".repeat(256));
    assert_eq!(page[0].viewers, u64::from(u32::MAX));
    assert_eq!(page[1].unique_id, "creator1");
}

#[test]
fn guest_directory_refusal_allows_public_lookup_but_rate_limit_stops_it() {
    let failure = |kind| Frame::Rooms {
        result: Err(tiktools_provider_api::discovery::DiscoveryFailure {
            kind,
            message: "private upstream detail".into(),
        }),
    };
    assert_eq!(
        directory_rooms(failure(DiscoveryFailureKind::RateLimited)),
        Err(Code::TOO_MANY_REQUESTS)
    );
    assert_eq!(
        directory_rooms(failure(DiscoveryFailureKind::Transport)),
        Err(Code::BAD_GATEWAY)
    );
    assert!(
        directory_rooms(failure(DiscoveryFailureKind::AuthRequired))
            .unwrap()
            .is_empty()
    );
    let direct = |id: &str| {
        direct_room(
            Frame::Room {
                room_id: Some(id.into()),
            },
            "creator",
        )
    };
    assert_eq!(direct("123").unwrap()[0].room_id, "123");
    assert_eq!(direct("-123"), Err(Code::BAD_GATEWAY));
    assert_eq!(direct("0123"), Err(Code::BAD_GATEWAY));
    assert!(
        direct_room(Frame::Room { room_id: None }, "creator")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn upstream_session_failures_do_not_sign_the_user_out() {
    for error in [
        ProviderError::EmptySession,
        ProviderError::SessionExpired,
        ProviderError::ChallengeRequired,
    ] {
        assert_eq!(upstream_status(error), Code::FAILED_DEPENDENCY);
    }
}

#[test]
fn projection_preserves_wire_ids_and_excludes_private_and_replayed_data() {
    let mut chat = item(Event::Chat(ChatEvent {
        comment: "hello\n".into(),
        user: EventUser {
            unique_id: "ana".into(),
            nickname: "Ana".into(),
            sec_uid: "private ID".into(),
            avatar_url: Some("https://example.invalid".into()),
            ..Default::default()
        },
        ..Default::default()
    }));
    let empty = HashSet::new();
    assert_eq!(
        project(chat.clone(), &empty),
        Some(json!({
            "type":"chat","comment":"hello","msgId":u64::MAX.to_string(),"isHistory":false,
            "user":{"nickname":"Ana","uniqueId":"ana"}
        }))
    );
    chat.metadata.is_history = true;
    assert!(project(chat.clone(), &empty).is_none());
    chat.metadata.is_history = false;
    chat.metadata.msg_id = 0;
    assert!(project(chat, &empty).is_none());
    assert!(
        project(
            item(Event::Extension {
                data: json!({"extra":true})
            }),
            &empty
        )
        .is_none()
    );
}

#[test]
fn gift_streaks_social_actions_and_counters_reach_the_web_projection() {
    let gifts = HashSet::from(["15".into()]);
    let project = |event| project(item(event), &gifts).unwrap();
    let gift = project(Event::Gift(GiftEvent {
        gift_name: "Rose".into(),
        gift_id: 15,
        repeat_count: 4,
        ..Default::default()
    }));
    assert_eq!(gift["giftName"], "Rose");
    assert_eq!(gift["repeatCount"], 4);
    assert_eq!(gift["streakable"], true);
    assert_eq!(gift["repeatEnd"], false);
    for action in [1, 3] {
        let social = project(Event::Social(SocialEvent {
            action,
            ..Default::default()
        }));
        assert_eq!(social["action"], action);
    }
    let like = project(Event::Like(LikeEvent {
        count: 9,
        ..Default::default()
    }));
    assert_eq!(like["likeCount"], 9);
    let viewers = project(Event::RoomUser(RoomUserEvent {
        total: 8,
        total_user: 12,
        ..Default::default()
    }));
    assert_eq!(viewers["viewerCount"], 8);
    assert_eq!(viewers["totalUser"], 12);
    assert!(viewers.get("user").is_none());
}

// Explicit local release smoke. Test builds never download software or
// contact TikTok. The provider emits Hello before receiving a Connect request.
#[tokio::test]
#[ignore = "requires a local, signed Linux release in TEST_TIKTOK_PROVIDER_DIR"]
async fn signed_release_hello_and_eof() {
    let dir = std::path::PathBuf::from(std::env::var_os("TEST_TIKTOK_PROVIDER_DIR").unwrap());
    verify_dir(&dir).unwrap();
    let mut child = launch(&dir).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let stdout = child.stdout.as_mut().unwrap();
        assert!(matches!(frame::read(stdout).await, Ok(Frame::Hello {
            id, protocol: frame::PROTOCOL
        }) if id == ID));
        drop(child.stdin.take());
        child.wait().await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn browse_uses_guest_identity_and_the_desktop_discovery_default() {
    for (term, expected) in [("", "live"), ("música", "música")] {
        let Request::Browse {
            session_cookie,
            keyword,
            offset,
        } = guest_directory(term, 20)
        else {
            panic!("expected a read-only directory request");
        };
        assert!(session_cookie.is_empty());
        assert_eq!(keyword, expected);
        assert_eq!(offset, 20);
        assert!(creator("", false).is_err());
    }
}

#[test]
fn guest_pagination_uses_upstream_positions_even_after_filtering() {
    let room = LiveRoom {
        unique_id: "active".into(),
        room_id: "123".into(),
        nickname: String::new(),
        title: String::new(),
        viewers: 3,
    };
    let page = vec![room];
    assert_eq!(directory_next(&page, 0), Some(20));
    assert_eq!(directory_next(&page, 20), Some(40));
    assert_eq!(directory_next(&page, 40), Some(60));
    assert_eq!(directory_next(&page, 60), None);
    assert_eq!(directory_next(&[], 0), None);
}
