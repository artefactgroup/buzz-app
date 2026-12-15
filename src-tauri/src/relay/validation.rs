//! Event-template validation for `relay_sign`.
//!
//! Enforces packaged desktop signing boundaries matching `browser-host/relay-broker.mjs`.
use super::{
    catalog, channel_writes, hex_key, origin, scheduled, workflow_uuid, Result, LIVE_CANVAS_BYTES,
};
use crate::identity::EventTemplate;
use buzz_agent_controller::ARTIFACT_CONTENT_BYTES;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MESSAGE_CONTENT_BYTES: usize = 32 * 1024;
const REPORT_CONTENT_BYTES: usize = 32_000;
const FEEDBACK_CONTENT_BYTES: usize = 32 * 1024;
const FEEDBACK_TAGS_BYTES: usize = 64 * 1024;
const AGENT_RECORD_FRAME_BYTES: usize = 64 * 1024;
const PROFILE_CONTENT_BYTES: usize = 16_000;
const STATUS_TEXT_LIMIT: usize = 100;
const EMOJI_SET_COORDINATE: &str = "buzz:custom-emoji";
const FUTURE_SKEW_SECS: u64 = 300;
const MIB: u64 = 1024 * 1024;

const EMOJI_SVG_PREFIX: &str = "data:image/svg+xml,";
const EMOJI_SVG_HEAD_PREFIX: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" rx="256" fill=""#;
const EMOJI_SVG_HEAD_SUFFIX: &str =
    r#""/><text x="50%" y="56%" dominant-baseline="middle" text-anchor="middle" font-size="258">"#;
const EMOJI_SVG_TAIL: &str = "</text></svg>";

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

pub(super) fn validate_event(community: &str, event: &EventTemplate) -> Result<()> {
    validate_event_at(community, event, unix_now())
}

pub(super) fn validate_event_at(community: &str, event: &EventTemplate, now: u64) -> Result<()> {
    let mut relay = origin(community)?;
    match event.kind {
        22242 => {
            relay.set_scheme("wss").map_err(|_| "Invalid relay")?;
            let relay_tags: Vec<_> = event
                .tags
                .iter()
                .filter(|t| t.first().map(String::as_str) == Some("relay"))
                .collect();
            let challenges: Vec<_> = event
                .tags
                .iter()
                .filter(|t| t.first().map(String::as_str) == Some("challenge"))
                .collect();
            if !event.content.is_empty()
                || event.tags.len() != 2
                || relay_tags.len() != 1
                || relay_tags[0].len() != 2
                || Url::parse(&relay_tags[0][1]).ok().as_ref() != Some(&relay)
                || challenges.len() != 1
                || challenges[0].len() != 2
                || challenges[0][1].is_empty()
                || challenges[0][1].len() > 4096
            {
                return Err("Relay authentication does not match this community".into());
            }
        }
        0 => {
            if !valid_profile(event) {
                return Err("Profile rejected".into());
            }
        }
        5 => {
            if !valid_message_deletion(event)
                && !valid_reaction_deletion(event)
                && !valid_managed_agent_deletion(event)
            {
                validate_workflow_template(event)?;
            }
        }
        7 | 9 | 40003 => {
            if !valid_message_template(event) {
                return Err("Message rejected".into());
            }
        }
        1984 => {
            if !valid_report(event) {
                return Err("Report rejected".into());
            }
        }
        9000 => {
            if !valid_agent_enrollment(event) && !valid_channel_invite(event) {
                return Err("Agent enrollment or channel operation unavailable or invalid".into());
            }
        }
        9001 => {
            if !valid_agent_removal(event) {
                return Err("Agent removal invalid".into());
            }
        }
        9007 => {
            if event.created_at > MAX_SAFE_INTEGER || !channel_writes::creation(event) {
                return Err("Agent enrollment or channel operation unavailable or invalid".into());
            }
        }
        9030..=9032 => {
            if !valid_member_command(event) {
                return Err("Invalid member change".into());
            }
        }
        20001 => {
            if !valid_presence(event) {
                return Err("Invalid presence update".into());
            }
        }
        20002 => {
            if !valid_typing(event) {
                return Err("Invalid typing indicator".into());
            }
        }
        20003 => {
            if !valid_agent_presence(event) {
                return Err("Invalid agent presence".into());
            }
        }
        28936 => {
            crate::relay_policy::removable(community)?;
            // A NIP-43 leave request revokes the signer's own membership: empty
            // content and exactly the NIP-70 protected tag, nothing else.
            if !event.content.is_empty() || event.tags != vec![vec!["-".to_string()]] {
                return Err("A leave request carries no content or other tags".into());
            }
        }
        30030 => {
            if !valid_emoji_set(event, now) {
                return Err("Emoji set rejected".into());
            }
        }
        30175 | 30178 => {
            if !catalog::valid(event) {
                return Err("Malformed catalog publication".into());
            }
        }
        30177 => {
            if !valid_agent_record(event) {
                return Err("Malformed agent record".into());
            }
        }
        30315 => {
            if !valid_status(event, now) {
                return Err("Status rejected".into());
            }
        }
        scheduled::INSTRUCTION_KIND => {
            scheduled::valid_template(event)?;
        }
        30620 | 46020 => {
            validate_workflow_template(event)?;
        }
        40010 | 40011 => {
            if !valid_pin_command(event) {
                return Err("Invalid pin command".into());
            }
        }
        40100 => {
            if !valid_canvas(event) {
                return Err("Malformed Canvas save".into());
            }
        }
        42000 => {
            if !valid_product_feedback(event, &relay) {
                return Err("Product feedback rejected".into());
            }
        }
        45010 => {
            if event.created_at > MAX_SAFE_INTEGER {
                return Err("Malformed artifact event".into());
            }
            if event.content.len() > ARTIFACT_CONTENT_BYTES {
                return Err("Relay event is too large".into());
            }
        }
        48103 => {
            if !valid_huddle_ending(event) {
                return Err("Invalid Huddle ending".into());
            }
        }
        _ => {
            return Err("This event is not supported by the packaged relay connection".into());
        }
    }
    Ok(())
}

fn valid_presence(event: &EventTemplate) -> bool {
    event.created_at <= MAX_SAFE_INTEGER
        && event.tags.is_empty()
        && matches!(event.content.as_str(), "online" | "away" | "offline")
}

fn valid_typing(event: &EventTemplate) -> bool {
    let channel = |tag: &[String]| {
        matches!(tag, [name, id] if name == "h" && !id.is_empty()
            && id.len() <= 128 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
    };
    let reference = |tag: &[String], marker: &str| {
        matches!(tag, [name, id, relay, role]
            if name == "e" && hex_key(id) && relay.is_empty() && role == marker)
    };
    let scoped = match event.tags.as_slice() {
        [h] => channel(h),
        [h, reply] => channel(h) && reference(reply, "reply"),
        [h, root, reply] => channel(h) && reference(root, "root") && reference(reply, "reply"),
        _ => false,
    };
    event.content.is_empty() && scoped
}

fn valid_agent_presence(event: &EventTemplate) -> bool {
    // Owner presence for agents: a status and one `p` tag per agent; the
    // relay keeps only the agents the signer owns.
    matches!(event.content.as_str(), "online" | "offline")
        && !event.tags.is_empty()
        && event.tags.len() <= 256
        && event
            .tags
            .iter()
            .all(|tag| matches!(tag.as_slice(), [name, key] if name == "p" && hex_key(key)))
}

fn valid_huddle_ending(event: &EventTemplate) -> bool {
    let body = serde_json::from_str::<Value>(&event.content).ok();
    let room = body
        .as_ref()
        .and_then(|body| body.get("ephemeral_channel_id"))
        .and_then(Value::as_str);
    let tags: Vec<_> = event
        .tags
        .iter()
        .filter(|tag| !matches!(tag.first().map(String::as_str), Some("client-id" | "ms")))
        .collect();
    event
        .tags
        .iter()
        .all(|tag| match tag.first().map(String::as_str) {
            Some("client-id") => {
                matches!(tag.as_slice(), [_, id] if uuid::Uuid::parse_str(id).is_ok())
            }
            Some("ms") => {
                matches!(tag.as_slice(), [_, ms] if ms.parse::<u16>().is_ok_and(|ms| ms < 1000))
            }
            _ => true,
        })
        && matches!(tags.as_slice(), [tag] if matches!(tag.as_slice(), [name, parent]
            if name == "h" && uuid::Uuid::parse_str(parent).is_ok()
                && room.is_some_and(|room| room != parent && uuid::Uuid::parse_str(room).is_ok())))
        && body
            .as_ref()
            .and_then(Value::as_object)
            .is_some_and(|body| body.len() == 1)
}

fn is_custom_reaction(value: &str) -> bool {
    let Some(inner) = value.strip_prefix(':').and_then(|s| s.strip_suffix(':')) else {
        return false;
    };
    (1..=64).contains(&inner.len())
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_reaction_content(value: &str) -> bool {
    value.chars().count() <= 64 || is_custom_reaction(value)
}

/// Match `validMessageTemplate` in `browser-host/relay-broker.mjs`.
fn valid_message_template(event: &EventTemplate) -> bool {
    if !matches!(event.kind, 7 | 9 | 40003)
        || event.content.trim().is_empty()
        || event.content.len() > MESSAGE_CONTENT_BYTES
        || event.created_at > MAX_SAFE_INTEGER
    {
        return false;
    }
    let h_count = event
        .tags
        .iter()
        .filter(|tag| {
            tag.first().map(String::as_str) == Some("h")
                && tag.get(1).is_some_and(|value| !value.is_empty())
        })
        .count();
    if h_count != 1 {
        return false;
    }
    let references: Vec<_> = event
        .tags
        .iter()
        .filter(|tag| tag.first().map(String::as_str) == Some("e"))
        .collect();
    match event.kind {
        40003 => {
            event.content == event.content.trim()
                && references.len() == 1
                && references[0].len() == 2
                && hex_key(&references[0][1])
                && event.tags.iter().all(|tag| {
                    tag.first().is_some_and(|name| {
                        matches!(
                            name.as_str(),
                            "h" | "e" | "emoji" | "client-id" | "imeta" | "thread-title"
                        )
                    })
                })
                // NIP-TT: at most one thread-title decision, "1" claims, "0" withdraws.
                && event
                    .tags
                    .iter()
                    .filter(|tag| tag[0] == "thread-title")
                    .all(|tag| tag.len() == 2 && matches!(tag[1].as_str(), "1" | "0"))
                && event.tags.iter().filter(|tag| tag[0] == "thread-title").count() <= 1
        }
        7 => {
            event.content == event.content.trim()
                && valid_reaction_content(&event.content)
                && references.len() == 1
                && references[0].len() == 2
                && hex_key(&references[0][1])
        }
        9 => {
            let canonical = |tag: &[String], marker: &str| {
                tag.len() == 4 && hex_key(&tag[1]) && tag[2].is_empty() && tag[3] == marker
            };
            match references.as_slice() {
                [] => true,
                [reply] => canonical(reply, "reply"),
                [root, reply] => {
                    canonical(root, "root") && canonical(reply, "reply") && root[1] != reply[1]
                }
                _ => false,
            }
        }
        _ => false,
    }
}

/// NIP-56 message report: exactly one author and one typed message target.
fn valid_report(event: &EventTemplate) -> bool {
    if event.kind != 1984
        || event.content != event.content.trim()
        || event.content.len() > REPORT_CONTENT_BYTES
        || event.created_at > MAX_SAFE_INTEGER
        || event.tags.len() != 2
    {
        return false;
    }
    let [author, target] = event.tags.as_slice() else {
        return false;
    };
    matches!(author.as_slice(), [p, key] if p == "p" && hex_key(key))
        && matches!(
            target.as_slice(),
            [e, id, category]
                if e == "e"
                    && hex_key(id)
                    && matches!(
                        category.as_str(),
                        "spam"
                            | "profanity"
                            | "nudity"
                            | "impersonation"
                            | "malware"
                            | "illegal"
                            | "other"
                    )
        )
}

/// Only explicit bot enrollment; never removal, role elevation or arbitrary kind-9000 tags.
fn valid_agent_enrollment(event: &EventTemplate) -> bool {
    if event.kind != 9000
        || !event.content.is_empty()
        || event.created_at > MAX_SAFE_INTEGER
        || event.tags.len() != 4
    {
        return false;
    }
    let mut seen = HashSet::with_capacity(4);
    for tag in &event.tags {
        let [name, value] = tag.as_slice() else {
            return false;
        };
        if !seen.insert(name.as_str()) {
            return false;
        }
        let ok = match name.as_str() {
            "h" | "client-id" => channel_writes::uuid(value),
            "p" => hex_key(value),
            "role" => value == "bot",
            _ => false,
        };
        if !ok {
            return false;
        }
    }
    seen.len() == 4
}

/// Channel member invitation (kind 9000): mirrors `validChannelCommand` in `browser-host/channel-commands.mjs`.
fn valid_channel_invite(event: &EventTemplate) -> bool {
    if event.kind != 9000 || !event.content.is_empty() || event.created_at > MAX_SAFE_INTEGER {
        return false;
    }
    let mut tags = event.tags.as_slice();
    let mut has_client = false;
    if let Some(last) = tags.last() {
        if last.first().map(String::as_str) == Some("client-id") {
            let [_, id] = last.as_slice() else {
                return false;
            };
            if !channel_writes::uuid(id) {
                return false;
            }
            has_client = true;
            tags = &tags[..tags.len() - 1];
        }
    }
    let mut has_migration = false;
    if let Some(last) = tags.last() {
        if last.first().map(String::as_str) == Some("migration") {
            let [_, source] = last.as_slice() else {
                return false;
            };
            if source.is_empty() {
                return false;
            }
            has_migration = true;
            tags = &tags[..tags.len() - 1];
        }
    }
    let Some(first) = tags.first() else {
        return false;
    };
    if !matches!(first.as_slice(), [name, id] if name == "h" && channel_writes::uuid(id)) {
        return false;
    }
    let rest = &tags[1..];
    let (people, role) = match rest.last() {
        Some(last) if last.first().map(String::as_str) == Some("role") => {
            (&rest[..rest.len() - 1], Some(last))
        }
        _ => (rest, None),
    };
    if people.is_empty() || people.len() > 100 {
        return false;
    }
    let mut distinct = HashSet::with_capacity(people.len());
    for tag in people {
        let [name, key] = tag.as_slice() else {
            return false;
        };
        if name != "p" || !hex_key(key) || !distinct.insert(key.as_str()) {
            return false;
        }
    }
    match role {
        None => true,
        Some(tag) => match tag.as_slice() {
            [_, value] if value == "member" || value == "guest" => true,
            [_, value] if value == "bot" => people.len() > 1 || (has_migration && has_client),
            _ => false,
        },
    }
}

/// Base Buzz agent removal (kind 9001): mirrors `validAgentRemoval` in `browser-host/relay-broker.mjs`.
fn valid_agent_removal(event: &EventTemplate) -> bool {
    if event.kind != 9001
        || !event.content.is_empty()
        || event.created_at > MAX_SAFE_INTEGER
        || event.tags.len() != 3
    {
        return false;
    }
    matches!(event.tags[0].as_slice(), [name, id] if name == "h" && channel_writes::uuid(id))
        && matches!(event.tags[1].as_slice(), [name, key] if name == "p" && hex_key(key))
        && matches!(
            event.tags[2].as_slice(),
            [name, id] if name == "client-id" && channel_writes::uuid(id)
        )
}

/// Custom emoji set (kind 30030): mirrors `validEmojiSetTemplate` in `src/features/relay/emoji.ts`.
fn valid_emoji_set(event: &EventTemplate, now: u64) -> bool {
    if event.kind != 30030
        || !event.content.is_empty()
        || event.created_at > MAX_SAFE_INTEGER
        || event.created_at > now.saturating_add(FUTURE_SKEW_SECS)
    {
        return false;
    }
    let Some((first, rest)) = event.tags.split_first() else {
        return false;
    };
    if first.as_slice() != ["d", EMOJI_SET_COORDINATE] {
        return false;
    }
    let mut codes = HashSet::with_capacity(rest.len());
    for tag in rest {
        let [name, code, url] = tag.as_slice() else {
            return false;
        };
        if name != "emoji"
            || !(1..=64).contains(&code.len())
            || !code
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
            || !codes.insert(code.as_str())
            || url.is_empty()
            || url != url.trim()
            || url.encode_utf16().count() > 2048
        {
            return false;
        }
    }
    true
}

/// Owner-signed agent record (kind 30177): mirrors `validAgentRecord` in `browser-host/relay-broker.mjs`.
fn valid_agent_record(event: &EventTemplate) -> bool {
    if event.kind != 30177 || event.created_at > MAX_SAFE_INTEGER {
        return false;
    }
    let coordinates: Vec<_> = event
        .tags
        .iter()
        .filter(|tag| tag.first().map(String::as_str) == Some("d"))
        .collect();
    if coordinates.len() != 1 || coordinates[0].len() != 2 || !hex_key(&coordinates[0][1]) {
        return false;
    }
    let frame = serde_json::json!([
        "EVENT",
        {
            "id": "0".repeat(64),
            "pubkey": "0".repeat(64),
            "created_at": event.created_at,
            "kind": event.kind,
            "tags": event.tags,
            "content": event.content,
            "sig": "0".repeat(128),
        }
    ]);
    if serde_json::to_vec(&frame).map_or(true, |bytes| bytes.len() > AGENT_RECORD_FRAME_BYTES) {
        return false;
    }
    let Ok(Value::Object(body)) = serde_json::from_str::<Value>(&event.content) else {
        return false;
    };
    body.get("name")
        .and_then(Value::as_str)
        .is_some_and(|name| !name.trim().is_empty())
        && body
            .get("parallelism")
            .and_then(Value::as_u64)
            .is_some_and(|n| n <= MAX_SAFE_INTEGER)
        && body.get("respond_to").and_then(Value::as_str).is_some()
}

/// NIP-38 general user status (kind 30315): mirrors `validStatusTemplate` in `browser-host/user-status.mjs`.
fn valid_status(event: &EventTemplate, now: u64) -> bool {
    if event.kind != 30315
        || event.created_at > MAX_SAFE_INTEGER
        || event.created_at > now.saturating_add(FUTURE_SKEW_SECS)
        || event.tags.len() > 3
    {
        return false;
    }
    let mut keys = HashSet::with_capacity(event.tags.len());
    let mut has_general = false;
    let mut emoji_val: Option<&str> = None;
    let mut emoji_url: Option<&str> = None;
    let mut expiration: Option<&str> = None;
    for tag in &event.tags {
        let Some(key) = tag.first().map(String::as_str) else {
            return false;
        };
        if !matches!(key, "d" | "emoji" | "expiration") || !keys.insert(key) {
            return false;
        }
        match tag.as_slice() {
            [k, value] if k == "d" => {
                if value == "general" {
                    has_general = true;
                }
            }
            [k, value] if k == "emoji" => {
                emoji_val = Some(value.as_str());
            }
            [k, value, url] if k == "emoji" => {
                emoji_val = Some(value.as_str());
                emoji_url = Some(url.as_str());
            }
            [k, value] if k == "expiration" => {
                expiration = Some(value.as_str());
            }
            _ => return false,
        }
    }
    if !has_general {
        return false;
    }
    let emoji_text = emoji_val.unwrap_or("");
    if event.content.encode_utf16().count() > STATUS_TEXT_LIMIT
        || emoji_text.encode_utf16().count() > STATUS_TEXT_LIMIT
        || event.content.contains(['\r', '\n'])
        || emoji_text.contains(['\r', '\n'])
    {
        return false;
    }
    if let Some(val) = emoji_val {
        if val.trim().is_empty() {
            return false;
        }
        if let Some(url) = emoji_url {
            if !valid_status_emoji_url(val, url) {
                return false;
            }
        }
    }
    if let Some(exp) = expiration {
        if exp.is_empty()
            || !exp.bytes().all(|b| b.is_ascii_digit())
            || exp.parse::<u64>().map_or(true, |n| n > MAX_SAFE_INTEGER)
        {
            return false;
        }
    }
    // Clearing is a durable replacement without an expiration.
    !event.content.trim().is_empty() || emoji_val.is_some() || expiration.is_none()
}

fn valid_status_emoji_url(emoji: &str, url: &str) -> bool {
    if !is_custom_reaction(emoji) || url != url.trim() || url.encode_utf16().count() > 2048 {
        return false;
    }
    let lower = url.as_bytes();
    let rest = if lower.len() >= 8 && lower[..8].eq_ignore_ascii_case(b"https://") {
        &url[8..]
    } else if lower.len() >= 7 && lower[..7].eq_ignore_ascii_case(b"http://") {
        &url[7..]
    } else {
        return false;
    };
    rest.chars().next().is_some_and(|c| !c.is_whitespace())
}

/// Product feedback (kind 42000): mirrors `validProductFeedback` in `browser-host/relay-broker.mjs`.
fn valid_product_feedback(event: &EventTemplate, media_origin: &Url) -> bool {
    if event.kind != 42000
        || event.content.trim().is_empty()
        || event.content.len() > FEEDBACK_CONTENT_BYTES
        || event.created_at > MAX_SAFE_INTEGER
    {
        return false;
    }
    if !event
        .tags
        .iter()
        .all(|tag| match tag.first().map(String::as_str) {
            Some("imeta") => tag.len() >= 6,
            Some("category" | "client-id") => tag.len() == 2,
            _ => false,
        })
    {
        return false;
    }
    if serde_json::to_vec(&event.tags).map_or(true, |bytes| bytes.len() > FEEDBACK_TAGS_BYTES) {
        return false;
    }
    let categories: Vec<_> = event
        .tags
        .iter()
        .filter(|tag| tag[0] == "category")
        .collect();
    if categories.len() > 1
        || categories
            .first()
            .is_some_and(|tag| !matches!(tag[1].as_str(), "bug" | "praise" | "needs-work"))
    {
        return false;
    }
    for tag in event.tags.iter().filter(|tag| tag[0] == "imeta") {
        let mut fields = HashMap::new();
        for part in &tag[1..] {
            let Some((key, value)) = part.split_once(' ') else {
                return false;
            };
            if key.is_empty() || fields.insert(key, value).is_some() {
                return false;
            }
        }
        let (Some(&url_str), Some(&mime), Some(&size_str), Some(&sha256), Some(&filename)) = (
            fields.get("url"),
            fields.get("m"),
            fields.get("size"),
            fields.get("x"),
            fields.get("filename"),
        ) else {
            return false;
        };
        if filename.is_empty()
            || filename.contains(['/', '\\'])
            || filename.len() > 255
            || filename
                .chars()
                .any(|c| (c as u32) < 32 || (c as u32) == 127)
            || !hex_key(sha256)
            || !matches!(
                mime,
                "image/jpeg"
                    | "image/png"
                    | "image/gif"
                    | "image/webp"
                    | "application/octet-stream"
                    | "text/plain"
            )
            || size_str.is_empty()
            || size_str.starts_with('0')
            || !size_str.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(size) = size_str.parse::<u64>() else {
            return false;
        };
        let limit = match mime {
            "image/gif" => 10 * MIB,
            m if m.starts_with("image/") => 50 * MIB,
            _ => 100 * MIB,
        };
        if size < 1 || size > limit {
            return false;
        }
        let Ok(parsed) = media_origin.join(url_str) else {
            return false;
        };
        if parsed.origin() != media_origin.origin()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return false;
        }
        let Some(rest) = parsed.path().strip_prefix("/media/") else {
            return false;
        };
        let extension = if rest == sha256 {
            None
        } else if let Some(ext) = rest.strip_prefix(sha256).and_then(|s| s.strip_prefix('.')) {
            if (1..=8).contains(&ext.len())
                && ext
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            {
                Some(ext)
            } else {
                return false;
            }
        } else {
            return false;
        };
        let expected_ext = match mime {
            "image/jpeg" => Some("jpg"),
            "image/png" => Some("png"),
            "image/gif" => Some("gif"),
            "image/webp" => Some("webp"),
            _ => None,
        };
        if expected_ext.is_some() && extension != expected_ext {
            return false;
        }
    }
    true
}

/// Profile metadata (kind 0): mirrors the profile save policy in `native-api.ts` and `relay-broker.mjs`.
fn valid_profile(event: &EventTemplate) -> bool {
    if event.kind != 0
        || event.created_at > MAX_SAFE_INTEGER
        // No tags, or only NIP-70's protected tag.
        || !(event.tags.is_empty() || event.tags == [vec!["-".to_string()]])
        || event.content.len() > PROFILE_CONTENT_BYTES
    {
        return false;
    }
    let Ok(Value::Object(body)) = serde_json::from_str::<Value>(&event.content) else {
        return false;
    };
    let Some(name) = body.get("name").and_then(Value::as_str) else {
        return false;
    };
    if name.trim().is_empty() || name.encode_utf16().count() > 100 {
        return false;
    }
    if let Some(picture) = body.get("picture") {
        if !picture.is_null() && !picture.as_str().is_some_and(valid_profile_picture) {
            return false;
        }
    }
    if let Some(about) = body.get("about") {
        if !about.is_null()
            && !about
                .as_str()
                .is_some_and(|s| s.encode_utf16().count() <= 500)
        {
            return false;
        }
    }
    true
}

fn valid_profile_picture(value: &str) -> bool {
    if value.is_empty() || legacy_emoji_picture(value.trim()) {
        return true;
    }
    if value.encode_utf16().count() > 2048 {
        return false;
    }
    Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
    })
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn legacy_emoji_picture(picture: &str) -> bool {
    let Some(encoded) = picture.strip_prefix(EMOJI_SVG_PREFIX) else {
        return false;
    };
    if picture.encode_utf16().count() > 16_384 {
        return false;
    }
    let Some(svg) = percent_decode(encoded) else {
        return false;
    };
    let Some(after_prefix) = svg.strip_prefix(EMOJI_SVG_HEAD_PREFIX) else {
        return false;
    };
    let Some(color) = after_prefix.get(..7) else {
        return false;
    };
    if !color.starts_with('#') || !color[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let Some(after_head) = after_prefix[7..].strip_prefix(EMOJI_SVG_HEAD_SUFFIX) else {
        return false;
    };
    let Some(text) = after_head.strip_suffix(EMOJI_SVG_TAIL) else {
        return false;
    };
    let mut tokens = 0usize;
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(next) = rest
            .strip_prefix("&amp;")
            .or_else(|| rest.strip_prefix("&lt;"))
            .or_else(|| rest.strip_prefix("&gt;"))
        {
            rest = next;
        } else {
            let mut chars = rest.chars();
            let ch = chars.next().unwrap();
            if matches!(ch, '<' | '>' | '&') {
                return false;
            }
            rest = chars.as_str();
        }
        tokens += 1;
        if tokens > 384 {
            return false;
        }
    }
    if tokens == 0 {
        return false;
    }
    let emoji = text
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&");
    emoji.encode_utf16().count() <= 64
}

/** Match the broker's NIP-43 member command shape (`memberCommand` in
 * `src/features/communities/admin-protocol.ts`); the relay decides authority. */
fn valid_member_command(event: &EventTemplate) -> bool {
    let target = |tag: &[String]| matches!(tag, [name, key] if name == "p" && hex_key(key));
    let role = |tag: &[String]| matches!(tag, [name, role] if name == "role" && (role == "admin" || role == "member"));
    event.content.is_empty()
        && match (event.kind, event.tags.as_slice()) {
            (9031, [p]) => target(p),
            (9030 | 9032, [p, r]) => target(p) && role(r),
            _ => false,
        }
}

// Match the broker's purpose-bound Canvas admission, including legacy untagged retries.
fn valid_canvas(event: &EventTemplate) -> bool {
    event.content.len() <= LIVE_CANVAS_BYTES
        && event
            .tags
            .iter()
            .filter(|tag| tag.first().map(String::as_str) == Some("canvas-instructions"))
            .count()
            <= 1
        && event
            .tags
            .iter()
            .filter(|tag| tag.first().map(String::as_str) == Some("h"))
            .count()
            == 1
        && event
            .tags
            .iter()
            .filter(|tag| tag.first().map(String::as_str) == Some("expected-revision"))
            .count()
            <= 1
        && event.tags.iter().all(|tag| {
            if tag.len() != 2 {
                return false;
            }
            match tag[0].as_str() {
                "h" => channel_writes::uuid(&tag[1]),
                "client-id" => tag[1].encode_utf16().count() <= 128,
                "canvas-instructions" => tag[1] == "unapproved",
                "expected-revision" => {
                    tag[1] == "none"
                        || (tag[1].len() == 64
                            && tag[1]
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                }
                _ => false,
            }
        })
}

/** Only the owner's managed-agent coordinate may use this global kind-5 shape. */
fn valid_managed_agent_deletion(event: &EventTemplate) -> bool {
    if !event.content.is_empty()
        // Signed events return to JavaScript; timestamps must fit Number.MAX_SAFE_INTEGER.
        || event.created_at > MAX_SAFE_INTEGER
        || event.tags.iter().any(|tag| {
            tag.len() != 2
                || tag[1].len() > 256
                || !matches!(tag[0].as_str(), "a" | "k" | "client-id")
        })
        || event
            .tags
            .iter()
            .enumerate()
            .any(|(i, tag)| event.tags[..i].iter().any(|prior| prior[0] == tag[0]))
        || event
            .tags
            .iter()
            .any(|tag| tag[0] == "k" && tag[1] != "30177")
    {
        return false;
    }
    let Some(coordinate) = event.tags.iter().find(|tag| tag[0] == "a") else {
        return false;
    };
    let mut parts = coordinate[1].split(':');
    parts.next() == Some("30177")
        && parts.next().is_some_and(hex_key)
        && parts.next().is_some_and(hex_key)
        && parts.next().is_none()
}

/** One reaction outside any channel, such as a star on a shared agent. Like
 * every kind-5 without `h`, the relay derives scope from the single target and
 * deletes it only for its author. */
fn valid_reaction_deletion(event: &EventTemplate) -> bool {
    event.kind == 5
        && event.content.is_empty()
        && event.created_at <= MAX_SAFE_INTEGER
        && event
            .tags
            .iter()
            .all(|tag| tag.len() == 2 && tag[1].len() <= 256)
        && event
            .tags
            .iter()
            .all(|tag| matches!(tag[0].as_str(), "e" | "k" | "client-id"))
        && ["e", "k"]
            .iter()
            .all(|name| event.tags.iter().filter(|tag| tag[0] == *name).count() == 1)
        && event
            .tags
            .iter()
            .filter(|tag| tag[0] == "client-id")
            .count()
            <= 1
        && event.tags.iter().any(|tag| tag[0] == "k" && tag[1] == "7")
        && event
            .tags
            .iter()
            .any(|tag| tag[0] == "e" && hex_key(&tag[1]))
}

/** A pin (40010) or unpin (40011): one channel and one message, as the
 * broker's `validPinCommand`; the relay decides who may pin what. */
fn valid_pin_command(event: &EventTemplate) -> bool {
    let tag = |name: &str| {
        event
            .tags
            .iter()
            .filter(|tag| tag.first().map(String::as_str) == Some(name))
            .collect::<Vec<_>>()
    };
    event.content.is_empty()
        && event.created_at <= MAX_SAFE_INTEGER
        && event
            .tags
            .iter()
            .all(|tag| tag.len() == 2 && matches!(tag[0].as_str(), "h" | "e" | "client-id"))
        && matches!(tag("h").as_slice(), [h] if !h[1].is_empty() && h[1].len() <= 256)
        && matches!(tag("e").as_slice(), [e] if hex_key(&e[1]))
        && tag("client-id").len() <= 1
}

/** Keep the shared kind-5 writer aligned with the broker's channel-local deletion shape. */
fn valid_message_deletion(event: &EventTemplate) -> bool {
    if event.kind != 5
        || event.created_at > MAX_SAFE_INTEGER
        || !event.content.is_empty()
        || event.tags.len() > 106
        || event
            .tags
            .iter()
            .any(|tag| tag.len() != 2 || !matches!(tag[0].as_str(), "h" | "e" | "k" | "client-id"))
    {
        return false;
    }
    let channels: Vec<_> = event.tags.iter().filter(|tag| tag[0] == "h").collect();
    let targets: Vec<_> = event.tags.iter().filter(|tag| tag[0] == "e").collect();
    let kinds: Vec<_> = event.tags.iter().filter(|tag| tag[0] == "k").collect();
    channels.len() == 1
        && !channels[0][1].is_empty()
        && channels[0][1].encode_utf16().count() <= 256
        && (1..=100).contains(&targets.len())
        && targets.iter().all(|tag| hex_key(&tag[1]))
        && targets
            .iter()
            .enumerate()
            .all(|(i, tag)| targets[..i].iter().all(|prior| prior[1] != tag[1]))
        && (1..=3).contains(&kinds.len())
        && kinds
            .iter()
            .all(|tag| matches!(tag[1].as_str(), "7" | "9" | "40002"))
}

fn validate_workflow_template(event: &EventTemplate) -> Result<()> {
    let expected = if event.kind == 5 { "a" } else { "d" };
    if event.tags.len() > 8
        || event.content.len() > 24_000
        || (event.kind != 30620 && !event.content.is_empty())
        || event.tags.iter().any(|tag| {
            tag.len() != 2
                || tag.iter().any(|value| value.len() > 256)
                || !matches!(
                    tag[0].as_str(),
                    "h" | "d" | "a" | "expected-revision" | "client-id"
                )
        })
        || event.tags.iter().filter(|tag| tag[0] == "h").count() != 1
        || event.tags.iter().filter(|tag| tag[0] == expected).count() != 1
        || event.tags.iter().any(|tag| {
            (tag[0] == "d" && expected != "d")
                || (tag[0] == "a" && expected != "a")
                || (tag[0] == "expected-revision" && event.kind != 30620)
        })
        || event
            .tags
            .iter()
            .enumerate()
            .any(|(i, tag)| event.tags[..i].iter().any(|prior| prior[0] == tag[0]))
    {
        return Err("Malformed workflow command".into());
    }
    let coordinate = &event.tags.iter().find(|tag| tag[0] == expected).unwrap()[1];
    let id = if event.kind == 5 {
        let Some(("30620", owner, id)) = coordinate
            .split_once(':')
            .and_then(|(kind, rest)| rest.split_once(':').map(|(owner, id)| (kind, owner, id)))
        else {
            return Err("Malformed workflow command".into());
        };
        if !hex_key(owner) {
            return Err("Malformed workflow command".into());
        }
        id
    } else {
        coordinate.as_str()
    };
    if !workflow_uuid(id)
        || !workflow_uuid(&event.tags.iter().find(|tag| tag[0] == "h").unwrap()[1])
        || event
            .tags
            .iter()
            .any(|tag| tag[0] == "expected-revision" && !hex_key(&tag[1]))
    {
        return Err("Malformed workflow command".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const COMMUNITY: &str = "https://relay.example";
    const NOW: u64 = 1_700_000_000;
    const CHAN: &str = "11111111-1111-4111-8111-111111111111";
    const CLIENT: &str = "22222222-2222-4222-8222-222222222222";

    fn hex(ch: char) -> String {
        ch.to_string().repeat(64)
    }

    fn ev(kind: u16, created_at: u64, content: &str, tags: Vec<Vec<String>>) -> EventTemplate {
        EventTemplate {
            kind,
            created_at,
            content: content.into(),
            tags,
        }
    }

    fn tag(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn messages_reactions_and_edits_require_channel_and_canonical_refs() {
        let a = hex('a');
        let b = hex('b');
        // 10,922 3-byte CJK chars = 32,766 UTF-8 bytes (above 32,000, within 32 KiB outbox budget).
        let max_cjk = "あ".repeat(10_922);
        let over_cjk = "あ".repeat(10_923);
        for valid in [
            ev(9, NOW, "hello", vec![tag(&["h", CHAN])]),
            ev(9, NOW, &max_cjk, vec![tag(&["h", CHAN])]),
            ev(
                9,
                NOW,
                "nested",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a, "", "root"]),
                    tag(&["e", &b, "", "reply"]),
                ],
            ),
            ev(7, NOW, "+", vec![tag(&["h", CHAN]), tag(&["e", &a])]),
            ev(
                7,
                NOW,
                &format!(":{}:", "a".repeat(64)),
                vec![tag(&["h", CHAN]), tag(&["e", &a])],
            ),
            ev(
                40003,
                NOW,
                "edited",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["client-id", CLIENT]),
                ],
            ),
            ev(
                40003,
                NOW,
                &max_cjk,
                vec![tag(&["h", CHAN]), tag(&["e", &a])],
            ),
            ev(
                40003,
                NOW,
                "title",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["thread-title", "1"]),
                ],
            ),
            ev(
                40003,
                NOW,
                "title",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["thread-title", "0"]),
                ],
            ),
        ] {
            assert!(validate_event_at(COMMUNITY, &valid, NOW).is_ok());
        }
        for invalid in [
            ev(9, NOW, "   ", vec![tag(&["h", CHAN])]),
            ev(9, NOW, &over_cjk, vec![tag(&["h", CHAN])]),
            ev(9, NOW, "orphan", vec![]),
            ev(
                9,
                NOW,
                "reversed",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &b, "", "reply"]),
                    tag(&["e", &a, "", "root"]),
                ],
            ),
            ev(7, NOW, " + ", vec![tag(&["h", CHAN]), tag(&["e", &a])]),
            ev(7, NOW, "+", vec![tag(&["h", CHAN])]),
            ev(
                40003,
                NOW,
                "edited",
                vec![tag(&["h", CHAN]), tag(&["e", &a]), tag(&["p", &b])],
            ),
            ev(
                40003,
                NOW,
                &over_cjk,
                vec![tag(&["h", CHAN]), tag(&["e", &a])],
            ),
            ev(
                40003,
                NOW,
                "title",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["thread-title", "yes"]),
                ],
            ),
            ev(
                40003,
                NOW,
                "title",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["thread-title", "1", "extra"]),
                ],
            ),
            ev(
                40003,
                NOW,
                "title",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["e", &a]),
                    tag(&["thread-title", "1"]),
                    tag(&["thread-title", "0"]),
                ],
            ),
        ] {
            assert!(validate_event_at(COMMUNITY, &invalid, NOW).is_err());
        }
    }

    #[test]
    fn channel_membership_and_agent_enrollment_reject_admin_elevation() {
        let a = hex('a');
        let b = hex('b');
        for valid in [
            ev(
                9000,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["role", "bot"]),
                    tag(&["client-id", CLIENT]),
                ],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![tag(&["h", CHAN]), tag(&["p", &a]), tag(&["role", "guest"])],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["p", &b]),
                    tag(&["role", "bot"]),
                ],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["role", "bot"]),
                    tag(&["migration", "slack"]),
                    tag(&["client-id", CLIENT]),
                ],
            ),
            ev(
                9001,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["client-id", CLIENT]),
                ],
            ),
        ] {
            assert!(validate_event_at(COMMUNITY, &valid, NOW).is_ok());
        }
        for invalid in [
            ev(
                9000,
                NOW,
                "",
                vec![tag(&["h", CHAN]), tag(&["p", &a]), tag(&["role", "admin"])],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["role", "admin"]),
                    tag(&["client-id", CLIENT]),
                ],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![tag(&["h", CHAN]), tag(&["p", &a]), tag(&["role", "bot"])],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![
                    tag(&["h", CHAN]),
                    tag(&["p", &a]),
                    tag(&["role", "bot"]),
                    tag(&["migration", "slack"]),
                ],
            ),
            ev(
                9000,
                NOW,
                "",
                vec![tag(&["h", CHAN]), tag(&["p", &a]), tag(&["p", &a])],
            ),
            ev(9001, NOW, "", vec![tag(&["h", CHAN]), tag(&["p", &a])]),
        ] {
            assert!(validate_event_at(COMMUNITY, &invalid, NOW).is_err());
        }
    }

    #[test]
    fn profile_allows_only_the_protected_tag() {
        let body = r#"{"name":"Ada"}"#;
        let p = hex('b');
        for (tags, ok) in [
            (vec![], true),
            (vec![tag(&["-"])], true),
            (vec![tag(&["-"]), tag(&["p", &p])], false),
            (vec![tag(&["x"])], false),
            (vec![tag(&["-", "extra"])], false),
        ] {
            assert_eq!(
                validate_event_at(COMMUNITY, &ev(0, NOW, body, tags.clone()), NOW).is_ok(),
                ok,
                "{tags:?}"
            );
        }
    }

    #[test]
    fn profile_presence_status_emoji_and_agent_records_enforce_shapes() {
        let a = hex('a');
        let legacy_svg = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22512%22%20height%3D%22512%22%20viewBox%3D%220%200%20512%20512%22%3E%3Crect%20width%3D%22512%22%20height%3D%22512%22%20rx%3D%22256%22%20fill%3D%22%23112233%22%2F%3E%3Ctext%20x%3D%2250%25%22%20y%3D%2256%25%22%20dominant-baseline%3D%22middle%22%20text-anchor%3D%22middle%22%20font-size%3D%22258%22%3E%F0%9F%90%9D%3C%2Ftext%3E%3C%2Fsvg%3E";
        for valid in [
            ev(
                0,
                NOW,
                r#"{"name":"Ada","picture":"https://relay.example/media/avatar.png","about":"Engineer"}"#,
                vec![],
            ),
            ev(
                0,
                NOW,
                &format!(r#"{{"name":"Ada","picture":"{legacy_svg}"}}"#),
                vec![],
            ),
            ev(20001, NOW, "online", vec![]),
            ev(
                30030,
                NOW + 300,
                "",
                vec![
                    tag(&["d", "buzz:custom-emoji"]),
                    tag(&[
                        "emoji",
                        "party_blob",
                        "https://relay.example/media/party.png",
                    ]),
                ],
            ),
            ev(
                30177,
                NOW,
                r#"{"name":"Builder","parallelism":2,"respond_to":"owner-only"}"#,
                vec![tag(&["d", &a])],
            ),
            ev(
                30315,
                NOW,
                "In a meeting",
                vec![
                    tag(&["d", "general"]),
                    tag(&["emoji", ":focus:", "https://relay.example/media/focus.png"]),
                    tag(&["expiration", "1700003600"]),
                ],
            ),
            ev(30315, NOW, "", vec![tag(&["d", "general"])]),
        ] {
            assert!(validate_event_at(COMMUNITY, &valid, NOW).is_ok());
        }
        for invalid in [
            ev(
                0,
                NOW,
                r#"{"name":"Ada","picture":"http://relay.example/a.png"}"#,
                vec![],
            ),
            ev(
                0,
                NOW,
                r#"{"name":"Ada","picture":"data:image/svg+xml,%3Csvg%3E%3Cscript%3E%3C%2Fscript%3E%3C%2Fsvg%3E"}"#,
                vec![],
            ),
            ev(
                0,
                NOW,
                &format!(
                    r#"{{"name":"Ada","picture":"{}"}}"#,
                    legacy_svg.replace("%F0%9F%90%9D", "%+f")
                ),
                vec![],
            ),
            ev(0, NOW, r#"{"name":"Ada"}"#, vec![tag(&["p", &a])]),
            ev(20001, NOW, "busy", vec![]),
            ev(20001, NOW, "away", vec![tag(&["h", CHAN])]),
            ev(30030, NOW + 301, "", vec![tag(&["d", "buzz:custom-emoji"])]),
            ev(
                30030,
                NOW,
                "",
                vec![
                    tag(&["d", "buzz:custom-emoji"]),
                    tag(&["emoji", "Party", "https://relay.example/media/party.png"]),
                ],
            ),
            ev(
                30177,
                NOW,
                r#"{"name":"Builder","parallelism":2}"#,
                vec![tag(&["d", &a])],
            ),
            ev(
                30177,
                NOW,
                r#"{"name":"Builder","parallelism":2,"respond_to":"owner-only"}"#,
                vec![tag(&["d", "not-hex"])],
            ),
            ev(
                30315,
                NOW,
                "",
                vec![tag(&["d", "general"]), tag(&["expiration", "1700003600"])],
            ),
            ev(30315, NOW, "line 1\nline 2", vec![tag(&["d", "general"])]),
            ev(30315, NOW, "music", vec![tag(&["d", "music"])]),
            ev(30315, NOW + 301, "soon", vec![tag(&["d", "general"])]),
        ] {
            assert!(validate_event_at(COMMUNITY, &invalid, NOW).is_err());
        }
    }

    #[test]
    fn reports_and_product_feedback_validate_targets_and_same_origin_media() {
        let a = hex('a');
        let b = hex('b');
        let valid_imeta = vec![
            "imeta".to_string(),
            format!("url https://relay.example/media/{b}.png"),
            "m image/png".to_string(),
            "size 1234".to_string(),
            format!("x {b}"),
            "filename screenshot.png".to_string(),
        ];
        let wrong_ext = vec![
            "imeta".to_string(),
            format!("url https://relay.example/media/{b}.jpg"),
            "m image/png".to_string(),
            "size 1234".to_string(),
            format!("x {b}"),
            "filename screenshot.png".to_string(),
        ];
        let foreign_origin = vec![
            "imeta".to_string(),
            format!("url https://evil.example/media/{b}.png"),
            "m image/png".to_string(),
            "size 1234".to_string(),
            format!("x {b}"),
            "filename screenshot.png".to_string(),
        ];
        for valid in [
            ev(
                1984,
                NOW,
                "spam",
                vec![tag(&["p", &a]), tag(&["e", &b, "spam"])],
            ),
            ev(
                42000,
                NOW,
                "Composer scrolled past the bottom.",
                vec![
                    tag(&["category", "bug"]),
                    tag(&["client-id", CLIENT]),
                    valid_imeta,
                ],
            ),
        ] {
            assert!(validate_event_at(COMMUNITY, &valid, NOW).is_ok());
        }
        for invalid in [
            ev(
                1984,
                NOW,
                "bad",
                vec![tag(&["p", &a]), tag(&["e", &b, "off-topic"])],
            ),
            ev(42000, NOW, "Bad extension", vec![wrong_ext]),
            ev(42000, NOW, "Wrong origin", vec![foreign_origin]),
            ev(42000, NOW, "Bad cat", vec![tag(&["category", "feature"])]),
            ev(
                42000,
                NOW,
                "Duplicate imeta key",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "m image/png".to_string(),
                    "size 1234".to_string(),
                    format!("x {b}"),
                    "filename screenshot.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Zero size",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "size 0".to_string(),
                    format!("x {b}"),
                    "filename screenshot.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Leading zero size",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "size 0123".to_string(),
                    format!("x {b}"),
                    "filename screenshot.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Oversized gif",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.gif"),
                    "m image/gif".to_string(),
                    format!("size {}", 10 * MIB + 1),
                    format!("x {b}"),
                    "filename clip.gif".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Oversized png",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    format!("size {}", 50 * MIB + 1),
                    format!("x {b}"),
                    "filename huge.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Path separator filename",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "size 1234".to_string(),
                    format!("x {b}"),
                    "filename dir/shot.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Control char filename",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "size 1234".to_string(),
                    format!("x {b}"),
                    "filename bad\x01.png".to_string(),
                ]],
            ),
            ev(
                42000,
                NOW,
                "Overlong filename",
                vec![vec![
                    "imeta".to_string(),
                    format!("url https://relay.example/media/{b}.png"),
                    "m image/png".to_string(),
                    "size 1234".to_string(),
                    format!("x {b}"),
                    format!("filename {}.png", "a".repeat(252)),
                ]],
            ),
        ] {
            assert!(validate_event_at(COMMUNITY, &invalid, NOW).is_err());
        }
    }

    #[test]
    fn channel_creation_and_artifacts_enforce_safe_integer_timestamps() {
        let mut creation = ev(
            9007,
            MAX_SAFE_INTEGER,
            "",
            vec![
                tag(&["h", CHAN]),
                tag(&["name", "engineering"]),
                tag(&["visibility", "open"]),
                tag(&["channel_type", "stream"]),
            ],
        );
        assert!(validate_event_at(COMMUNITY, &creation, NOW).is_ok());
        creation.created_at = MAX_SAFE_INTEGER + 1;
        assert!(validate_event_at(COMMUNITY, &creation, NOW).is_err());

        let mut artifact = ev(
            45010,
            MAX_SAFE_INTEGER,
            r#"{"version":1}"#,
            vec![tag(&["ar", "1"]), tag(&["d", CHAN])],
        );
        assert!(validate_event_at(COMMUNITY, &artifact, NOW).is_ok());
        artifact.created_at = MAX_SAFE_INTEGER + 1;
        assert!(validate_event_at(COMMUNITY, &artifact, NOW).is_err());
    }
}
