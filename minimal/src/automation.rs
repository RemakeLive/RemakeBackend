//! Portable browser rules. The relay stores data and never interprets it as code.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    #[schemars(length(max = 32))]
    actions: Vec<Action>,
    #[schemars(length(max = 32))]
    events: Vec<Rule>,
    variables: BTreeMap<String, PublicValue>,
    rates: BTreeMap<String, u16>,
    stage: bool,
    // Absent in earlier signed snapshots. Never synthesize a field on read.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present_catalog"
    )]
    #[schemars(with = "Profiles")]
    profiles: Option<Profiles>,
}

// A missing v1 catalog is valid. An explicit null is never a catalog.
fn present_catalog<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Profiles>, D::Error> {
    Profiles::deserialize(d).map(Some)
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profiles {
    active_id: String,
    #[schemars(length(max = 32))]
    packs: Vec<ProfilePack>,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProfilePack {
    id: String,
    name: String,
    description: String,
    event_ids: Vec<String>,
    action_ids: Vec<String>,
}

impl Profiles {
    fn valid(&self, workspace: &Workspace) -> bool {
        let mut ids = HashSet::from(["default"]);
        let mut events = BTreeMap::new();
        let mut actions = BTreeMap::new();
        if self.packs.len() > 32 {
            return false;
        }
        for pack in &self.packs {
            if pack.id.is_empty()
                || pack.id.trim() != pack.id
                || pack.id.chars().any(char::is_control)
                || !text(&pack.id, 64)
                || !ids.insert(&pack.id)
                || pack.name.trim().is_empty()
                || !text(&pack.name, 80)
                || !text(&pack.description, 500)
            {
                return false;
            }
            for id in &pack.action_ids {
                if !workspace.actions.iter().any(|a| &a.id == id)
                    || actions.insert(id, &pack.id).is_some()
                {
                    return false;
                }
            }
            for id in &pack.event_ids {
                if !workspace.events.iter().any(|e| &e.id == id)
                    || events.insert(id, &pack.id).is_some()
                {
                    return false;
                }
            }
        }
        // Unassigned records belong to the implicit default profile.
        ids.contains(self.active_id.as_str())
            && workspace.events.iter().all(|e| {
                e.action_ids
                    .iter()
                    .all(|id| actions.get(id) == events.get(&e.id))
            })
    }
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(
    tag = "type",
    content = "value",
    rename_all = "lowercase",
    deny_unknown_fields
)]
enum PublicValue {
    Text(String),
    Number(f64),
    Boolean(bool),
    List(Vec<String>),
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Action {
    schema_version: u8,
    id: String,
    name: String,
    enabled: bool,
    type_id: String,
    config: BTreeMap<String, String>,
}

impl Action {
    fn single(&self, key: &str) -> Option<&str> {
        if self.config.len() != 1 {
            return None;
        }
        self.config.get(key).map(String::as_str)
    }

    fn valid_config(&self, profiled: bool) -> bool {
        match self.type_id.as_str() {
            "core.log" => self.single("message").is_some_and(|s| text(s, 2000)),
            "overlay.show-alert" => {
                self.config.len() == 2
                    && self.config.get("text").is_some_and(|s| text(s, 512))
                    && self
                        .config
                        .get("document")
                        .is_some_and(|s| overlay_target(s))
            }
            "web.speak" if profiled => self
                .single("text")
                .is_some_and(|s| nonblank(s) && text(s, 512)),
            "web.bonus" if profiled => matches!(
                self.single("amount"),
                Some("1" | "5" | "10" | "25" | "50" | "100")
            ),
            "web.moderate" if profiled => matches!(self.single("mode"), Some("hide" | "mute")),
            _ => false,
        }
    }
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rule {
    schema_version: u8,
    id: String,
    name: String,
    trigger: String,
    enabled: bool,
    filters: Vec<Condition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    match_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    any_of: Option<Vec<Vec<Condition>>>,
    cooldown_ms: u32,
    cooldown_scope: String,
    run_mode: String,
    action_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
struct Condition {
    path: String,
    operator: String,
    value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    values: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quantifier: Option<String>,
    #[serde(rename = "as", default, skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
}

impl Rule {
    fn allows_moderation(&self) -> bool {
        let mut filters = self
            .filters
            .iter()
            .chain(self.any_of.iter().flatten().flatten())
            .peekable();
        self.trigger == "live.chat"
            && self.run_mode == "all"
            && self.cooldown_ms == 0
            && filters.peek().is_some()
            && filters.all(|filter| {
                // "contains" with a blank editor row could silently hide the entire chat.
                if matches!(filter.operator.as_str(), "is-true" | "is-false") {
                    return false;
                }
                match &filter.values {
                    Some(values) => !values.is_empty() && values.iter().all(|v| nonblank(v)),
                    None => filter.operator != "in" && nonblank(&filter.value),
                }
            })
    }
}

fn nonblank(s: &str) -> bool {
    s.chars().any(|c| !c.is_whitespace() && c != '\u{feff}')
}

fn text(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !s.contains('\0')
}
fn name(s: &str) -> bool {
    !s.trim().is_empty() && text(s, 200)
}
fn identifier(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

fn variable_key(key: &str) -> bool {
    key.len() <= 64
        && key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && !matches!(key, "__proto__" | "prototype" | "constructor")
}

fn overlay_target(id: &str) -> bool {
    if matches!(id, "main" | "stage-alerts" | "overlay-caption") {
        return true;
    }
    crate::overlay::valid_local_id(id)
        && id
            .strip_prefix("stage-alerts-")
            .or_else(|| id.strip_prefix("overlay-caption-"))
            .is_some_and(|suffix| {
                !suffix.is_empty()
                    && !suffix.starts_with('0')
                    && suffix.bytes().all(|b| b.is_ascii_digit())
            })
}

// Only public relay fields and command parts derived from the public comment
// can drive a hosted rule.
// A missing field could otherwise satisfy a negative condition on another topic.
fn event_field(trigger: &str, path: &str) -> bool {
    matches!(path, "event.user.uniqueId" | "event.user.nickname")
        || match trigger {
            "live.chat" => matches!(
                path,
                "event.data.comment"
                    | "event.data.prefix"
                    | "event.data.command"
                    | "event.data.args"
            ),
            "live.gift" => matches!(
                path,
                "event.data.giftName"
                    | "event.data.giftAmount"
                    | "event.data.comment"
                    | "event.data.repeatCount"
                    | "event.data.streakable"
                    | "event.data.repeatEnd"
            ),
            "live.room_notice" => matches!(
                path,
                "event.data.content" | "event.data.cost" | "event.data.comment"
            ),
            "live.subscription" => matches!(
                path,
                "event.data.months" | "event.data.gifted" | "event.data.memberCount"
            ),
            "live.like" => path == "event.data.count",
            "live.follow" | "live.share" => path == "event.data.action",
            _ => false,
        }
}

fn conditions(trigger: &str, values: &[Condition]) -> bool {
    values.len() <= 12
        && values.iter().all(|item| {
            event_field(trigger, &item.path)
                && text(&item.value, 512)
                && matches!(
                    item.operator.as_str(),
                    "eq" | "eq-text"
                        | "neq"
                        | "gt"
                        | "lt"
                        | "gte"
                        | "lte"
                        | "contains"
                        | "starts-with"
                        | "not-starts-with"
                        | "in"
                        | "is-true"
                        | "is-false"
                )
                && item
                    .values
                    .as_ref()
                    .is_none_or(|items| items.len() <= 32 && items.iter().all(|s| text(s, 512)))
                && matches!(item.quantifier.as_deref(), None | Some("any" | "all"))
                && item
                    .alias
                    .as_deref()
                    .is_none_or(|s| s.is_empty() || identifier(s))
        })
}

impl Workspace {
    pub(crate) fn has_profiles(&self) -> bool {
        self.profiles.is_some()
    }

    pub(crate) fn valid(&self) -> bool {
        let mut actions = BTreeMap::new();
        let mut events = HashSet::new();
        const SOURCES: [&str; 6] = ["chat", "gift", "like", "share", "follow", "join"];
        self.actions.len() <= 32
            && self.events.len() <= 32
            && self.variables.len() <= 32
            && self.rates.len() == SOURCES.len()
            && SOURCES
                .iter()
                .all(|k| self.rates.get(*k).is_some_and(|n| *n <= 10000))
            && self.variables.iter().all(|(key, v)| {
                variable_key(key)
                    && match v {
                        PublicValue::Text(s) => text(s, 512),
                        PublicValue::Number(n) => {
                            n.is_finite() && n.abs() <= 9_007_199_254_740_991.0
                        }
                        PublicValue::Boolean(_) => true,
                        PublicValue::List(list) => {
                            list.len() <= 32 && list.iter().all(|s| text(s, 128))
                        }
                    }
            })
            && self.actions.iter().all(|a| {
                identifier(&a.id)
                    && actions.insert(&a.id, a.type_id.as_str()).is_none()
                    && name(&a.name)
                    && matches!(a.schema_version, 1 | 2)
                    && a.valid_config(self.has_profiles())
            })
            && self.events.iter().all(|rule| {
                identifier(&rule.id)
                    && events.insert(&rule.id)
                    && name(&rule.name)
                    && rule.schema_version == 1
                    && rule.trigger.strip_prefix("live.").is_some_and(|s| {
                        SOURCES.contains(&s) || matches!(s, "room_notice" | "subscription")
                    })
                    && matches!(rule.run_mode.as_str(), "all" | "random")
                    && matches!(rule.cooldown_scope.as_str(), "user" | "global")
                    && matches!(rule.match_mode.as_deref(), None | Some("and" | "or"))
                    && conditions(&rule.trigger, &rule.filters)
                    && rule.any_of.as_ref().is_none_or(|groups| {
                        groups.len() <= 4
                            && groups
                                .iter()
                                .all(|g| !g.is_empty() && conditions(&rule.trigger, g))
                    })
                    && rule.action_ids.len() <= 16
                    && rule.action_ids.iter().all(|id| match actions.get(id) {
                        None => false,
                        // Moderation runs before effects, on every matching comment.
                        Some(&"web.moderate") => rule.allows_moderation(),
                        Some(_) => true,
                    })
            })
            && self.profiles.as_ref().is_none_or(|p| p.valid(self))
            && serde_json::to_vec(self).is_ok_and(|body| body.len() <= 7950)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    fn document() -> Value {
        json!({"schema":"automation/v1","workspace":{
            "actions":[{"schemaVersion":2,"typeId":"core.log","id":"log","name":"Welcome","enabled":true,"config":{"message":"Hello"}}],
            "events":[{"schemaVersion":1,"id":"new","name":"New","trigger":"live.join","enabled":true,
                "filters":[],"cooldownScope":"user","cooldownMs":500,"runMode":"all","actionIds":["log"]}],
            "variables":{"score":{"type":"number","value":5.4}},
            "rates":{"chat":1,"gift":1,"like":1,"share":1,"follow":1,"join":1},"stage":false
        }})
    }

    fn valid(v: Value) -> bool {
        serde_json::from_value::<crate::Document>(v).is_ok_and(|doc| doc.valid())
    }

    #[test]
    fn kick_filters_are_scoped_to_their_relay_topics() {
        let mut value = document();
        value["workspace"]["events"][0]["trigger"] = json!("live.room_notice");
        value["workspace"]["events"][0]["filters"] = json!([
            {"path":"event.data.content","operator":"eq","value":"Wave"},
            {"path":"event.data.cost","operator":"gte","value":"100"},
            {"path":"event.data.comment","operator":"contains","value":"hello"},
            {"path":"event.user.uniqueId","operator":"eq","value":"viewer"},
            {"path":"event.user.nickname","operator":"eq","value":"Viewer"}
        ]);
        assert!(valid(value.clone()));
        value["workspace"]["events"][0]["trigger"] = json!("live.gift");
        assert!(!valid(value.clone()));
        value["workspace"]["events"][0]["filters"] = json!([
            {"path":"event.data.giftAmount","operator":"eq-text","value":"99999999999999999999"},
            {"path":"event.data.comment","operator":"contains","value":"hello"}
        ]);
        assert!(valid(value.clone()));
        value["workspace"]["events"][0]["trigger"] = json!("live.room_notice");
        assert!(!valid(value.clone()));
        for path in [
            "event.platform",
            "event.data.status",
            "event.data.rewardTitle",
        ] {
            value["workspace"]["events"][0]["filters"][0]["path"] = json!(path);
            assert!(!valid(value.clone()), "{path}");
        }
    }

    #[test]
    fn browser_actions_accept_only_portable_values_and_filtered_chat_decisions() {
        let mut value = document();
        value["workspace"]["actions"][0]["typeId"] = json!("web.speak");
        value["workspace"]["actions"][0]["config"] = json!({"text":"Hello"});
        assert!(!valid(value.clone()));
        value["schema"] = json!("automation/v2");
        value["workspace"]["profiles"] = json!({"activeId":"default","packs":[]});
        assert!(valid(value.clone()));
        for (kind, config) in [
            ("web.speak", json!({"text":"  "})),
            ("web.speak", json!({"text":"\u{85}\u{feff}"})),
            ("web.speak", json!({"text":"a".repeat(513)})),
            ("web.speak", json!({"text":"Hey", "voice":"remote"})),
            ("web.bonus", json!({"amount":"-1"})),
            ("web.bonus", json!({"amount":10})),
            ("web.moderate", json!({"mode":"ban"})),
            ("core.fetch", json!({"url":"https://example.org"})),
        ] {
            let mut bad = value.clone();
            bad["workspace"]["actions"][0]["typeId"] = json!(kind);
            bad["workspace"]["actions"][0]["config"] = config;
            assert!(!valid(bad), "{kind}");
        }
        value["workspace"]["actions"][0]["typeId"] = json!("web.bonus");
        value["workspace"]["actions"][0]["config"] = json!({"amount":"10"});
        assert!(valid(value.clone()));
        value["workspace"]["actions"][0]["typeId"] = json!("web.moderate");
        value["workspace"]["actions"][0]["config"] = json!({"mode":"hide"});
        let event = &mut value["workspace"]["events"][0];
        event["trigger"] = json!("live.chat");
        event["cooldownMs"] = json!(0);
        assert!(!valid(value.clone()));
        value["workspace"]["events"][0]["filters"] = json!([
            {"path":"event.user.uniqueId","operator":"eq","value":"example"}
        ]);
        assert!(valid(value.clone()));
        value["workspace"]["actions"][0]["config"] = json!({"mode":"mute"});
        assert!(valid(value.clone()));
        for (key, invalid) in [
            ("trigger", json!("live.join")),
            ("cooldownMs", json!(1)),
            ("runMode", json!("random")),
            (
                "filters",
                json!([{"path":"event.data.comment","operator":"contains","value":""}]),
            ),
            (
                "anyOf",
                json!([[{"path":"event.data.comment","operator":"starts-with","value":"a","values":["a"," "]}]]),
            ),
        ] {
            let mut bad = value.clone();
            bad["workspace"]["events"][0][key] = invalid;
            assert!(!valid(bad), "{key}");
        }
    }

    #[test]
    fn profiles_are_atomic_and_older_clients_cannot_drop_them() {
        let old = document();
        let mut value = old.clone();
        value["schema"] = json!("automation/v2");
        assert!(!valid(value.clone()));
        value["workspace"]["profiles"] = Value::Null;
        assert!(!valid(value.clone()));
        value["workspace"]["profiles"] = json!({"activeId":"show","packs":[{
            "id":"show","name":"Show","description":"","actionIds":["log"],"eventIds":["new"]
        }]});
        assert!(valid(value.clone()));
        let mut record = crate::Record {
            id: "automations".into(),
            revision: 1,
            document: serde_json::from_value(old.clone()).unwrap(),
        };
        assert_eq!(serde_json::to_value(&record.document).unwrap(), old);
        assert!(record.document.valid_for_write());
        assert!(record.replace(serde_json::from_value(value.clone()).unwrap()));
        assert!(record.document.valid_for_write());
        assert!(!record.replace(serde_json::from_value(old.clone()).unwrap()));
        assert_eq!(record.revision, 2);
        assert!(record.restore_verified(serde_json::from_value(old).unwrap()));
        assert_eq!(record.revision, 3);
        for (path, replacement) in [
            ("/activeId", json!("unknown")),
            ("/packs/0/id", json!("default")),
            ("/packs/0/name", json!(" ")),
            ("/packs/0/actionIds", json!(["log", "log"])),
            ("/packs/0/eventIds", json!(["missing"])),
            ("/packs/0/eventIds", json!([])),
            ("/packs/0/actionIds", json!([])),
        ] {
            let mut bad = value.clone();
            *bad["workspace"]["profiles"].pointer_mut(path).unwrap() = replacement;
            assert!(!valid(bad), "{path}");
        }
    }

    #[test]
    fn transitional_v1_catalogs_can_only_be_restored_or_upgraded() {
        let mut legacy = document();
        legacy["workspace"]["profiles"] = json!({"activeId":"default","packs":[]});
        let mut record = crate::Record {
            id: "automations".into(),
            revision: 3,
            document: serde_json::from_value(legacy.clone()).unwrap(),
        };
        assert!(record.document.valid());
        assert!(!record.document.valid_for_write());
        assert_eq!(serde_json::to_value(&record.document).unwrap(), legacy);
        assert!(!record.replace(serde_json::from_value(document()).unwrap()));
        assert!(!record.replace(record.document.clone()));
        assert_eq!(record.revision, 3);
        legacy["schema"] = json!("automation/v2");
        assert!(record.replace(serde_json::from_value(legacy).unwrap()));
        assert_eq!(record.revision, 4);
        assert!(
            !record.restore_verified(
                serde_json::from_value(json!({
                    "schema":"note/v1", "text":"Wrong kind"
                }))
                .unwrap()
            )
        );
    }

    #[test]
    fn portable_rules_require_safe_sources_values_and_references() {
        let doc = document();
        assert!(valid(doc.clone()));
        for (path, value) in [
            ("/events/0/trigger", json!("shell.exec")),
            ("/events/0/actionIds", json!(["missing"])),
            ("/actions/0/typeId", json!("core.script")),
            ("/actions/0/config", json!({"message":"Hi","script":"x"})),
            (
                "/variables/score",
                json!({"type":"secret","value":"hidden"}),
            ),
            ("/rates/like", json!(10001)),
        ] {
            let mut bad = doc.clone();
            *bad["workspace"].pointer_mut(path).unwrap() = value;
            assert!(!valid(bad), "{path}");
        }
    }

    #[test]
    fn public_variable_names_must_be_usable_by_the_web_editor() {
        for (key, expected) in [
            ("_song.1-A", true),
            ("Title", true),
            (&"a".repeat(64), true),
            (&"a".repeat(65), false),
            (".leading", false),
            ("-leading", false),
            ("1leading", false),
            ("bad:key", false),
            ("constructor", false),
            ("__proto__", false),
            ("prototype", false),
        ] {
            let mut doc = document();
            doc["workspace"]["variables"][key] = json!({"type":"text","value":"Hello"});
            assert_eq!(valid(doc), expected, "{key}");
        }
    }

    #[test]
    fn overlays_target_main_or_an_exact_project_id() {
        for (id, expected) in [
            ("main", true),
            ("stage-alerts", true),
            ("stage-alerts-12", true),
            ("overlay-caption", true),
            ("overlay-caption-12", true),
            ("overlay-caption2", false),
            ("overlay-caption-", false),
            ("overlay-caption-0", false),
            ("overlay-caption-01", false),
            ("overlay-caption-7-copy", false),
            (&format!("overlay-caption-{}", "1".repeat(48)), true),
            (&format!("overlay-caption-{}", "1".repeat(49)), false),
            ("stage-alertsX", false),
            ("stage-alerts-", false),
            ("stage-alerts-0", false),
            ("stage-alerts-01", false),
            ("stage-alerts-1-copy", false),
            (&format!("stage-alerts-{}", "1".repeat(52)), false),
        ] {
            let mut doc = document();
            doc["workspace"]["stage"] = json!(!id.starts_with("overlay-caption"));
            let action = &mut doc["workspace"]["actions"][0];
            action["typeId"] = json!("overlay.show-alert");
            action["config"] = json!({"document":id, "text":"Hello"});
            assert_eq!(valid(doc), expected, "{id}");
        }
    }

    #[test]
    fn each_topic_accepts_its_public_projection_in_filters_and_alternatives() {
        for (trigger, path) in [
            ("live.chat", "event.data.comment"),
            ("live.chat", "event.data.prefix"),
            ("live.chat", "event.data.command"),
            ("live.chat", "event.data.args"),
            ("live.gift", "event.data.giftName"),
            ("live.gift", "event.data.repeatCount"),
            ("live.gift", "event.data.streakable"),
            ("live.gift", "event.data.repeatEnd"),
            ("live.like", "event.data.count"),
            ("live.follow", "event.data.action"),
            ("live.share", "event.data.action"),
            ("live.join", "event.user.uniqueId"),
            ("live.room_notice", "event.data.content"),
            ("live.subscription", "event.data.months"),
            ("live.subscription", "event.data.gifted"),
            ("live.subscription", "event.data.memberCount"),
        ] {
            let mut doc = document();
            let rule = &mut doc["workspace"]["events"][0];
            rule["trigger"] = json!(trigger);
            let condition = json!({"path":path, "operator":"eq", "value":"1"});
            rule["filters"] = json!([condition]);
            rule["anyOf"] = json!([[condition], [{
                "path":"event.user.nickname", "operator":"eq-text", "value":"Viewer"
            }]]);
            assert!(valid(doc), "{trigger}: {path}");
        }
    }

    #[test]
    fn command_fields_are_exclusive_to_chat() {
        for path in ["event.data.prefix", "event.data.command", "event.data.args"] {
            let mut doc = document();
            let rule = &mut doc["workspace"]["events"][0];
            rule["trigger"] = json!("live.gift");
            rule["filters"] = json!([{"path":path, "operator":"neq", "value":"skip"}]);
            assert!(!valid(doc), "{path}");
        }
    }

    #[test]
    fn unavailable_fields_and_malformed_alternatives_cannot_broaden_a_rule() {
        let mut doc = document();
        doc["workspace"]["events"][0]["trigger"] = json!("live.chat");
        let condition = json!({"path":"event.user.uniqueId","operator":"eq","value":"viewer"});
        for path in [
            "event.data.streakable",
            "event.user.isModerator",
            "event.data.action",
        ] {
            let unavailable = json!({"path":path, "operator":"is-false", "value":""});
            let mut draft = doc.clone();
            draft["workspace"]["events"][0]["filters"] = json!([unavailable]);
            assert!(!valid(draft), "{path}");
            let mut draft = doc.clone();
            draft["workspace"]["events"][0]["anyOf"] = json!([[condition], [unavailable]]);
            assert!(!valid(draft), "{path}");
        }
        for groups in [
            json!([[]]),
            json!([condition]),
            json!([vec![condition.clone(); 13]]),
            json!(vec![vec![condition.clone()]; 5]),
        ] {
            let mut draft = doc.clone();
            draft["workspace"]["events"][0]["anyOf"] = groups;
            assert!(!valid(draft));
        }
    }
}
