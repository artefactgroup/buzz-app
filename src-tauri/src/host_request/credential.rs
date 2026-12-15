//! A text request that carries a plugin's saved credential, added natively.
//!
//! Its URL must be spelled one way, at an origin, method and directory its
//! slot declares; the credential's header can't also come from the plugin.
//! The request task keeps the sign-out fence until it ends. The original
//! value travels with the request and its echo scrubber, so a later save
//! cannot change either, and nothing waits for the request. The answer is
//! chosen only if the vault still admits work and the release still stands,
//! checked after the response under the registry lock, which is held until
//! the answer is chosen, so no copy's management commits in between. That
//! check needs no key-store worker. Management in another copy that commits
//! after the credential is read and before the request reaches the network
//! doesn't stop it; its answer is then discarded.
//!
//! Local retirement stops dispatch or discards an outstanding response.
//! An issued request is never retried. A failed or repeated call can report
//! that nothing was sent only while its call ID remains unspent.

use super::scrub::{decode, Refused, Scrubber, Work};
use super::*;
use crate::host_secrets::{Credential, HostSecrets, Live, LATE_REQUEST};
use crate::identity::IdentityHost;
use buzzodz_plugins::secret_slots::SecretSlot;
use buzzodz_plugins::Manager;
use std::sync::Arc;
use zeroize::Zeroizing;

/// The same protected POST authority for checking a refusal and committing a send.
pub(super) type Authorize = Arc<dyn Fn(Claim) -> Result<(), String> + Send + Sync>;

const MAIN_ONLY: &str = "Credential requests require the main view";
const SPELLING: &str =
    "A credential request's URL needs one plain HTTPS spelling, with no fragment, \
     dot segments, repeated slashes or escaped path separators";
const UNDECLARED: &str = "Host request doesn't match its credential's declaration";
const FAILED: &str = "Host request failed; outcome unknown";
const TIMED_OUT: &str = "Host request timed out; outcome unknown";
const UNSUPPORTED: &str =
    "Host response can't be checked for the credential, so it was discarded; outcome unknown";
const TOO_LARGE: &str = "Host response is too large; outcome unknown";
const STALE: &str =
    "Plugins or Buzz changed while the request ran, so its response was discarded; outcome unknown";
const WORKER: &str = "Credential work stopped unexpectedly; outcome unknown";
const UNADMITTED: &str =
    "The credential's custody couldn't be confirmed when the response arrived, so it was \
     discarded; outcome unknown";
/// Response fields that are never returned.
const PRIVATE: &[&str] = &[
    "set-cookie",
    "cookie",
    "authorization",
    "proxy-authorization",
    "x-api-key",
];

/// How a credential request failed, decided where it failed.
enum Failure {
    /// Before the handoff; the reason, which doesn't yet say nothing was sent.
    Unsent(String),
    /// After the handoff, so the server may have acted on it.
    Unknown(String),
}
impl Failure {
    /// The plugin's answer. A refusal before the handoff says nothing was
    /// sent, unless its call ID was already spent: then the earlier call's
    /// outcome stays unknown.
    fn text(self, once: Option<&Authorize>) -> String {
        match self {
            Self::Unknown(error) => error,
            Self::Unsent(error) => match once.map(|check| check(Claim::Check)) {
                Some(Err(spent)) => spent,
                _ => format!("{error}; nothing was sent"),
            },
        }
    }
}

/// A validated request, before its credential is added.
struct Prepared {
    url: reqwest::Url,
    method: reqwest::Method,
    headers: HeaderMap,
    body: Option<String>,
}
impl Prepared {
    /// Whether `slot` declares this request's origin, method, directory and
    /// every header the caller set, which can't be the credential's own.
    /// `Accept-Encoding` is Buzz's by now, whatever the caller sent.
    fn allowed_by(&self, slot: &SecretSlot) -> Result<(), String> {
        let path = self.url.path();
        if !slot
            .origins
            .contains(&self.url.origin().ascii_serialization())
            || !(slot.methods.is_empty() || slot.methods.iter().any(|m| m == self.method.as_str()))
            || !(slot.path_prefixes.is_empty()
                || slot
                    .path_prefixes
                    .iter()
                    .any(|p| path.starts_with(p.as_str())))
            || self.headers.contains_key(&slot.header)
            || !self.headers.keys().all(|name| {
                name == reqwest::header::ACCEPT_ENCODING
                    || slot.allows_request_header(name.as_str())
            })
        {
            return Err(UNDECLARED.into());
        }
        Ok(())
    }
}

/// `raw` is spelled one way: `https://`, an authority, then a path with no
/// dot segment, empty segment, `;`, malformed escape or escaped `.`, `/`,
/// `\`, `?`, `#`, `%`, `;` or control byte, and no fragment. Its segments
/// decode to UTF-8 without a character that resembles that punctuation. URL
/// parsing would quietly normalize these, and servers decode them
/// differently; some read `;` as starting path parameters.
fn plainly_spelled(raw: &str) -> bool {
    let Some(rest) = raw
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &raw[8..])
    else {
        return false;
    };
    if raw
        .bytes()
        .any(|b| b.is_ascii_control() || matches!(b, b' ' | b'\\' | b'#'))
    {
        return false;
    }
    let authority = rest.find(['/', '?']).unwrap_or(rest.len());
    if authority == 0 {
        return false;
    }
    let after = &rest[authority..];
    let path = &after[..after.find('?').unwrap_or(after.len())];
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    segments.iter().enumerate().all(|(index, segment)| {
        (!segment.is_empty() || index + 1 == segments.len())
            && !matches!(*segment, "." | "..")
            && !segment.contains(';')
            && plain_escapes(segment.as_bytes())
    })
}

fn plain_escapes(segment: &[u8]) -> bool {
    let mut text = Vec::with_capacity(segment.len());
    let mut at = 0;
    while at < segment.len() {
        if segment[at] == b'%' {
            let decoded = segment.get(at + 1..at + 3).and_then(decode);
            match decoded {
                Some(b) if !b.is_ascii_control() && !b"./\\?#%;".contains(&b) => {
                    text.push(b);
                    at += 3;
                }
                _ => return false,
            }
        } else {
            text.push(segment[at]);
            at += 1;
        }
    }
    // Some servers read an overlong encoding, a dot leader or a fullwidth,
    // small or vertical form as the ASCII punctuation it resembles.
    std::str::from_utf8(&text).is_ok_and(|text| {
        !text.chars().any(|c| {
            matches!(c, '\u{2024}'..='\u{2026}' | '\u{fe10}'..='\u{fe19}'
                | '\u{fe50}'..='\u{fe6b}' | '\u{ff01}'..='\u{ff5e}')
        })
    })
}

fn prepare(request: &HostRequest) -> Result<Prepared, String> {
    if !plainly_spelled(&request.url) {
        return Err(SPELLING.into());
    }
    let (url, method, mut headers) = validate_request(request)?;
    // The response must be what the server sent, to be checked whole.
    headers.insert(
        reqwest::header::ACCEPT_ENCODING,
        HeaderValue::from_static("identity"),
    );
    Ok(Prepared {
        url,
        method,
        headers,
        body: request.body.clone(),
    })
}

/// The slot's header, marked sensitive: the raw value, or `<scheme> <value>`.
fn credential_header(slot: &SecretSlot, value: &[u8]) -> Result<(HeaderName, HeaderValue), String> {
    let name = HeaderName::from_bytes(slot.header.as_bytes()).map_err(|_| UNDECLARED.to_owned())?;
    let mut text = Zeroizing::new(Vec::with_capacity(slot.scheme.len() + 1 + value.len()));
    if !slot.scheme.is_empty() {
        text.extend_from_slice(slot.scheme.as_bytes());
        text.push(b' ');
    }
    text.extend_from_slice(value);
    let mut value = HeaderValue::from_bytes(&text).map_err(|_| UNDECLARED.to_owned())?;
    value.set_sensitive(true);
    Ok((name, value))
}

/// Send `request` with plugin `id`'s credential `slot`, as `label` asked.
#[allow(clippy::too_many_arguments)]
pub(super) async fn send(
    secrets: &HostSecrets,
    manager: Manager,
    identity: &IdentityHost,
    label: &str,
    id: String,
    revision: String,
    request: HostRequest,
    once: Option<Authorize>,
) -> Result<HostResponse, String> {
    let admitted = (|| {
        let deadline = tokio::time::Instant::now() + request_deadline(request.timeout_ms)?;
        if label != "main" {
            return Err(MAIN_ONLY.to_owned());
        }
        if once.is_some() && request.method != "POST" {
            return Err("Protected requests require POST".into());
        }
        let slot = request.secret_slot.clone().ok_or(UNDECLARED)?;
        let prepared = prepare(&request)?;
        let (live, waiter) = secrets.admit_request(identity, &id)?;
        Ok((deadline, slot, prepared, live, waiter))
    })();
    let answer = |failure: Failure| failure.text(once.as_ref());
    let (deadline, slot, prepared, live, waiter) =
        admitted.map_err(|error| answer(Failure::Unsent(error)))?;
    let consume = once.clone().map(|authorize| {
        let fingerprint = request.fingerprint();
        move || authorize(Claim::Consume(fingerprint))
    });
    let work = run(
        live,
        manager,
        identity.clone(),
        (id, revision, slot),
        prepared,
        deadline,
        consume,
    );
    let task = tauri::async_runtime::spawn(work);
    // Past the deadline the caller is answered; the request's own task keeps
    // what it holds until it ends, and can no longer be sent or delivered.
    match tokio::time::timeout_at(deadline, task).await {
        Ok(Ok(result)) => result.map_err(answer),
        Ok(Err(_)) if waiter.settle() => Err(WORKER.into()),
        Ok(Err(_)) => Err(answer(Failure::Unsent(
            "Credential work stopped unexpectedly".into(),
        ))),
        Err(_) if waiter.settle() => Err(TIMED_OUT.into()),
        Err(_) => Err(answer(Failure::Unsent(LATE_REQUEST.into()))),
    }
}

async fn run(
    live: Live,
    manager: Manager,
    identity: IdentityHost,
    (id, revision, slot): (String, String, String),
    prepared: Prepared,
    deadline: tokio::time::Instant,
    consume: Option<impl FnOnce() -> Result<(), String>>,
) -> Result<HostResponse, Failure> {
    let issued = async {
        // Built first, so nothing slow runs between the read and the send.
        let client = client(true)?;
        let prepared = Arc::new(prepared);
        let check = prepared.clone();
        let (live, read) = live
            .read(manager.clone(), id, revision, slot, move |slot| {
                check.allowed_by(slot)
            })
            .await?;
        let Credential {
            target,
            value: saved,
        } = read?;
        let (name, value) = credential_header(&target.slot, &saved)?;
        let scrubber = Scrubber::new(&saved);
        drop(saved);
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let mut headers = prepared.headers.clone();
        headers.insert(name, value);
        let mut builder = client
            .request(prepared.method.clone(), prepared.url.clone())
            .headers(headers)
            .timeout(remaining);
        if let Some(body) = &prepared.body {
            builder = builder.body(body.clone());
        }
        let built = builder.build().map_err(|_| UNDECLARED.to_owned())?;
        let pending = live.issue(&identity, deadline, || {
            if let Some(consume) = consume {
                consume()?;
            }
            Ok(client.execute(built))
        })?;
        // The header and the scrubber carry their own copies of the value.
        Ok::<_, String>((live, pending, target, scrubber))
    };
    let (live, pending, target, scrubber) = issued.await.map_err(Failure::Unsent)?;
    // Issued: from here on, a failure can't say what the server did.
    let answered = async {
        let raw = tokio::select! {
            received = tokio::time::timeout_at(deadline, receive(pending)) => {
                received.map_err(|_| TIMED_OUT.to_owned())??
            }
            // Stops receiving; whatever arrived is dropped with the connection.
            () = live.retired() => return Err(STALE.into()),
        };
        let viewer = live.viewer().to_owned();
        let (live, (checked, current)) = live
            .complete(move |live| {
                let checked = present(raw, &scrubber);
                drop(scrubber);
                let current = live
                    .check()
                    .map_err(|_| UNADMITTED.to_owned())
                    .and_then(|()| {
                        manager
                            .credential_held(&target, &viewer)
                            .map_err(|_| STALE.to_owned())
                    });
                (checked, current)
            })
            .await
            .map_err(|_| WORKER.to_owned())?;
        // Held until the answer is chosen.
        let held = current?;
        live.deliver(&identity, deadline).map_err(|error| {
            if error == LATE_REQUEST {
                TIMED_OUT
            } else {
                STALE
            }
            .to_owned()
        })?;
        #[cfg(test)]
        live.answer_chosen();
        drop((held, live));
        checked
    };
    answered.await.map_err(Failure::Unknown)
}

/// A response as received: every field, and the whole body.
struct Raw {
    status: u16,
    fields: Vec<(HeaderName, HeaderValue)>,
    body: Vec<u8>,
}

/// Receive the whole response within the text request's limits, counting
/// every field, the private ones included.
async fn receive(
    pending: impl std::future::Future<Output = reqwest::Result<reqwest::Response>>,
) -> Result<Raw, String> {
    let mut response = pending.await.map_err(|_| FAILED.to_owned())?;
    let status = response.status().as_u16();
    let mut bytes = 0;
    let mut fields = Vec::new();
    for (name, value) in response.headers() {
        bytes += name.as_str().len() + value.len();
        fields.push((name.clone(), value.clone()));
        if fields.len() > 64 || bytes > MAX_RESPONSE_HEADER_BYTES {
            return Err(TOO_LARGE.into());
        }
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED.to_owned())? {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(TOO_LARGE.into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Raw {
        status,
        fields,
        body,
    })
}

/// Text a scrubber can check: UTF-8 of a text, JSON, XML or form type, sent
/// without content encoding, and declaring no charset or one it reads. A
/// response with no body needs no type.
fn checkable(fields: &[(HeaderName, HeaderValue)], body: &[u8]) -> bool {
    let field = |wanted: &HeaderName| {
        fields
            .iter()
            .filter(|(name, _)| name == wanted)
            .map(|(_, value)| value.to_str().ok().map(str::trim))
            .collect::<Vec<_>>()
    };
    let encoded = field(&reqwest::header::CONTENT_ENCODING)
        .into_iter()
        .any(|value| !value.is_some_and(|v| v.eq_ignore_ascii_case("identity")));
    if encoded || std::str::from_utf8(body).is_err() {
        return false;
    }
    if body.is_empty() {
        return true;
    }
    let types = field(&reqwest::header::CONTENT_TYPE);
    let [Some(content_type)] = types.as_slice() else {
        return false;
    };
    let Some(MediaType {
        kind,
        subtype,
        parameters,
    }) = media_type(content_type)
    else {
        return false;
    };
    let text = kind == "text"
        || (kind == "application"
            && matches!(subtype.as_str(), "json" | "xml" | "x-www-form-urlencoded"))
        || (kind == "application" && (subtype.ends_with("+json") || subtype.ends_with("+xml")));
    // The body was checked as UTF-8 above, so a declaration may only agree
    // with that; nothing is ever decoded from another encoding.
    let charsets: Vec<_> = parameters
        .iter()
        .filter(|(name, _)| name == "charset")
        .map(|(_, value)| value.to_ascii_lowercase())
        .collect();
    text && match charsets.as_slice() {
        [] => true,
        [charset] if charset == "utf-8" => true,
        [charset] if charset == "us-ascii" => body.is_ascii(),
        _ => false,
    }
}

/// A Content-Type's type, subtype and parameters, names lowercased and
/// quoted values unescaped.
struct MediaType {
    kind: String,
    subtype: String,
    parameters: Vec<(String, String)>,
}

/// None unless the whole value parses (RFC 9110 §8.3.1).
fn media_type(value: &str) -> Option<MediaType> {
    let (essence, mut rest) = value.split_at(value.find(';').unwrap_or(value.len()));
    let (kind, subtype) = essence.trim_matches([' ', '\t']).split_once('/')?;
    if !is_token(kind) || !is_token(subtype) {
        return None;
    }
    let mut parameters = Vec::new();
    loop {
        rest = rest.trim_start_matches([' ', '\t']);
        if rest.is_empty() {
            break;
        }
        rest = rest.strip_prefix(';')?.trim_start_matches([' ', '\t']);
        if rest.is_empty() || rest.starts_with(';') {
            continue;
        }
        let (name, after) = rest.split_at(rest.find('=')?);
        if !is_token(name) {
            return None;
        }
        let after = &after[1..];
        let (parameter, left) = match after.strip_prefix('"') {
            Some(quoted) => quoted_string(quoted)?,
            None => {
                let end = after.find(|c| !is_tchar(c)).unwrap_or(after.len());
                (after[..end].to_owned(), &after[end..])
            }
        };
        if parameter.is_empty() && !after.starts_with('"') {
            return None;
        }
        parameters.push((name.to_ascii_lowercase(), parameter));
        rest = left;
    }
    Some(MediaType {
        kind: kind.to_ascii_lowercase(),
        subtype: subtype.to_ascii_lowercase(),
        parameters,
    })
}

/// A quoted string's value and what follows its closing quote.
fn quoted_string(quoted: &str) -> Option<(String, &str)> {
    let mut value = String::new();
    let mut chars = quoted.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => return Some((value, &quoted[at + 1..])),
            '\\' => value.push(chars.next()?.1),
            c => value.push(c),
        }
    }
    None
}

fn is_token(value: &str) -> bool {
    !value.is_empty() && value.chars().all(is_tchar)
}
fn is_tchar(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(c)
}

/// The response as the plugin may see it: private fields and fields named
/// after the credential dropped, every echo replaced, or nothing at all.
fn present(raw: Raw, scrubber: &Scrubber) -> Result<HostResponse, String> {
    if !checkable(&raw.fields, &raw.body) {
        return Err(UNSUPPORTED.into());
    }
    let refused = |refused| match refused {
        Refused::Work => UNSUPPORTED.to_owned(),
        Refused::Output => TOO_LARGE.to_owned(),
    };
    let mut work = Work::new();
    let mut headers = BTreeMap::new();
    let mut room = MAX_RESPONSE_HEADER_BYTES;
    for (name, value) in &raw.fields {
        let value = value.to_str().map_err(|_| UNSUPPORTED.to_owned())?;
        if PRIVATE.contains(&name.as_str())
            || scrubber
                .appears_folded(name.as_str().as_bytes(), &mut work)
                .map_err(refused)?
        {
            continue;
        }
        let value = scrubber
            .scrub(value.as_bytes(), room, &mut work)
            .map_err(refused)?;
        room = room
            .checked_sub(name.as_str().len() + value.len())
            .ok_or_else(|| TOO_LARGE.to_owned())?;
        let value = String::from_utf8(value).map_err(|_| UNSUPPORTED.to_owned())?;
        headers.insert(name.to_string(), value);
    }
    let body = scrubber
        .scrub(&raw.body, MAX_RESPONSE_BYTES, &mut work)
        .map_err(refused)?;
    Ok(HostResponse {
        status: raw.status,
        headers,
        body: String::from_utf8(body).map_err(|_| UNSUPPORTED.to_owned())?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(fields: &[(&str, &str)], body: &[u8]) -> Raw {
        Raw {
            status: 200,
            fields: fields
                .iter()
                .map(|(n, v)| {
                    (
                        HeaderName::from_bytes(n.as_bytes()).unwrap(),
                        HeaderValue::from_str(v).unwrap(),
                    )
                })
                .collect(),
            body: body.to_vec(),
        }
    }

    #[test]
    fn only_plain_https_spellings_carry_a_credential() {
        for url in [
            "https://api.example.test",
            "HTTPS://api.example.test/v1/items?q=a%2Fb",
            "https://api.example.test/v1/items%20list/caf%C3%A9",
            "https://api.example.test/v1/?a=../b",
            "https://api.example.test/v1/items?a=1;b=2",
        ] {
            assert!(plainly_spelled(url), "{url}");
        }
        for url in [
            "http://api.example.test/v1/",
            "https:///api.example.test/v1/",
            "https:/api.example.test/v1/",
            "https://api.example.test/v1/../admin",
            "https://api.example.test/v1/./items",
            "https://api.example.test/v1/%2e%2E/admin",
            "https://api.example.test/v1/%2fadmin",
            "https://api.example.test/v1/%5Cadmin",
            "https://api.example.test/v1/%252e%252e/admin",
            "https://api.example.test/v1/%25252e/admin",
            "https://api.example.test/v1/%3F",
            "https://api.example.test/v1/items;admin",
            "https://api.example.test/v1;x/items",
            "https://api.example.test/v1/items%3Badmin",
            "https://api.example.test/v1/items%3b",
            "https://api.example.test/v1/%0a",
            "https://api.example.test/v1/%zz",
            "https://api.example.test/v1/%2",
            "https://api.example.test/v1/%C0%AE%C0%AE/admin",
            "https://api.example.test/v1/%E9",
            "https://api.example.test/v1/%EF%BC%8E%EF%BC%8E/admin",
            "https://api.example.test/v1/\u{ff0e}\u{ff0e}/admin",
            "https://api.example.test/v1/\u{2025}/admin",
            "https://api.example.test/v1//items",
            "https://api.example.test/v1\\items",
            "https://api.example.test/v1/items#top",
            "https://api.example.test/v1/it ems",
            "https://api.example.test/v1/\titems",
        ] {
            assert!(!plainly_spelled(url), "{url}");
        }
    }

    #[test]
    fn a_slot_declares_the_origin_method_and_directory() {
        let slot = SecretSlot {
            id: "api".into(),
            label: "API".into(),
            origins: vec!["https://api.example.test".into()],
            header: "Authorization".into(),
            scheme: "Bearer".into(),
            methods: vec!["GET".into()],
            path_prefixes: vec!["/v1/".into()],
            request_headers: vec!["x-example-version".into()],
        };
        let check = |url: &str, method: &str, header: Option<&str>| {
            let mut request = HostRequest {
                url: url.into(),
                method: method.into(),
                headers: BTreeMap::new(),
                body: None,
                timeout_ms: None,
                secret_slot: Some("api".into()),
            };
            if let Some(header) = header {
                request.headers.insert(header.into(), String::new());
            }
            prepare(&request)?.allowed_by(&slot)
        };
        assert!(check("https://api.example.test/v1/items", "GET", None).is_ok());
        // A header every slot allows, the one this slot declares, and Buzz's own.
        for header in ["Accept", "X-Example-Version", "accept-encoding"] {
            assert!(
                check("https://API.example.test:443/v1/", "GET", Some(header)).is_ok(),
                "{header}"
            );
        }
        for header in ["x-api-key", "range", "x-http-method-override", "x-other"] {
            assert!(
                check("https://api.example.test/v1/items", "GET", Some(header)).is_err(),
                "{header}"
            );
        }
        for (url, method, header) in [
            ("https://api.example.test/v10/items", "GET", None),
            ("https://api.example.test/v1", "GET", None),
            ("https://api.example.test:8443/v1/items", "GET", None),
            ("https://other.example.test/v1/items", "GET", None),
            ("https://user@api.example.test/v1/items", "GET", None),
            ("https://api.example.test/v1/items", "POST", None),
            (
                "https://api.example.test/v1/items",
                "GET",
                Some("authorization"),
            ),
            (
                "https://api.example.test/v1/items",
                "GET",
                Some("AuThOrIzAtIoN"),
            ),
            ("https://api.example.test/v1/items", "GET", Some("Cookie")),
            ("https://api.example.test/v1/items", "GET", Some("HOST")),
        ] {
            assert!(
                check(url, method, header).is_err(),
                "{url} {method} {header:?}"
            );
        }
    }

    #[test]
    fn a_response_is_whole_checkable_text_or_nothing() {
        let scrubber = Scrubber::new(b"dummy-secret-value");
        let ok = present(
            raw(
                &[
                    ("content-type", "application/problem+json; charset=utf-8"),
                    ("location", "https://elsewhere.test/?k=dummy-secret-value"),
                    ("set-cookie", "a=b"),
                    ("x-api-key", "dummy-secret-value"),
                    ("x-dummy-secret-value", "named after it"),
                    ("x-echo", "ZHVtbXktc2VjcmV0LXZhbHVl"),
                ],
                br#"{"token":"dummy%2Dsecret-value"}"#,
            ),
            &scrubber,
        )
        .unwrap();
        assert_eq!(
            ok.headers,
            BTreeMap::from([
                (
                    "content-type".into(),
                    "application/problem+json; charset=utf-8".into()
                ),
                (
                    "location".into(),
                    "https://elsewhere.test/?k=[REDACTED]".into()
                ),
                ("x-echo".into(), "[REDACTED]".into()),
            ])
        );
        assert_eq!(ok.body, r#"{"token":"[REDACTED]"}"#);
        assert!(present(raw(&[], b""), &scrubber).is_ok());
        for (fields, body) in [
            (&[][..], &b"text"[..]),
            (
                &[("content-type", "application/octet-stream")][..],
                &b"text"[..],
            ),
            (&[("content-type", "image/png")][..], &b"text"[..]),
            (
                &[("content-type", "text/plain"), ("content-encoding", "gzip")][..],
                &b"text"[..],
            ),
            (&[("content-encoding", "gzip")][..], &b""[..]),
            (&[("content-type", "text/plain")][..], &b"\xff\xfe"[..]),
            (
                &[
                    ("content-type", "text/plain"),
                    ("content-type", "text/html"),
                ][..],
                &b"x"[..],
            ),
        ] {
            assert_eq!(
                present(raw(fields, body), &scrubber).err().as_deref(),
                Some(UNSUPPORTED),
                "{fields:?}"
            );
        }
        let mut obs = raw(&[("content-type", "text/plain")], b"x");
        obs.fields.push((
            HeaderName::from_static("x-obs"),
            HeaderValue::from_bytes(b"caf\xe9").unwrap(),
        ));
        assert_eq!(present(obs, &scrubber).err().as_deref(), Some(UNSUPPORTED));
        // Echoes that would grow past the limit refuse the whole response.
        let expanding = "e".repeat(2 * 1024 * 1024);
        assert_eq!(
            present(
                raw(&[("content-type", "text/plain")], expanding.as_bytes()),
                &Scrubber::new(b"e")
            )
            .err()
            .as_deref(),
            Some(TOO_LARGE)
        );
    }

    #[test]
    fn a_declared_charset_must_name_what_the_body_already_is() {
        let scrubber = Scrubber::new(b"dummy-secret-value");
        let shown = |content_type: &str, body: &[u8]| {
            present(raw(&[("content-type", content_type)], body), &scrubber)
                .err()
                .is_none_or(|error| error != UNSUPPORTED)
        };
        for content_type in [
            "text/plain",
            "TEXT/Plain;CharSet=UTF-8",
            "application/json; charset=\"utf-8\"",
            "text/plain ; format=flowed; charset=us-ascii",
            "text/plain; title=\"a; \\\"b\\\"\"; charset=utf-8",
        ] {
            assert!(shown(content_type, b"plain"), "{content_type}");
        }
        for (content_type, body) in [
            ("text/plain; charset=iso-8859-1", &b"plain"[..]),
            ("text/plain; charset=utf-16", &b"plain"[..]),
            ("text/plain; charset=utf8", &b"plain"[..]),
            ("text/plain; charset=utf-8; charset=utf-8", &b"plain"[..]),
            ("text/plain; charset=utf-8; CHARSET=latin1", &b"plain"[..]),
            ("text/plain; charset=us-ascii", "caf\u{e9}".as_bytes()),
            ("text/plain; charset=\"utf-8", &b"plain"[..]),
            ("text/plain; charset=", &b"plain"[..]),
            ("text/plain; charset", &b"plain"[..]),
            ("text/plain; charset=utf-8 x", &b"plain"[..]),
            ("text/plain; charset=utf-8,latin1", &b"plain"[..]),
            ("text /plain", &b"plain"[..]),
            ("text/", &b"plain"[..]),
        ] {
            assert!(!shown(content_type, body), "{content_type}");
        }
    }
}
