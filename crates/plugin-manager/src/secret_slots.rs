//! Declared credential slots: where a saved credential may be sent. A manifest
//! names the slot and its request policy; the value itself never appears in one.
use crate::{valid_id, HostGrants, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub const MAX_SLOTS: usize = 16;
const MAX_ORIGINS: usize = 16;
const MAX_PATH_PREFIXES: usize = 16;
const MAX_LABEL_BYTES: usize = 80;
const MAX_SCHEME_BYTES: usize = 32;
const MAX_PATH_PREFIX_BYTES: usize = 256;
const MAX_REQUEST_HEADERS: usize = 16;
/// The methods `host.request` sends.
const METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const HEADERS: &[&str] = &["authorization", "x-api-key"];
/// Request headers a plugin may set on any credential request.
const BASE_REQUEST_HEADERS: &[&str] = &[
    "accept",
    "accept-language",
    "content-type",
    "if-match",
    "if-modified-since",
    "if-none-match",
    "if-unmodified-since",
];
/// Request headers no slot can declare: Buzz or the connection sets them,
/// they carry a credential, or a server or proxy may take them for another
/// method, path, range or client than the request's own.
const DENIED_REQUEST_HEADERS: &[&str] = &[
    "accept-encoding",
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "forwarded",
    "host",
    "if-range",
    "keep-alive",
    "range",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "via",
    "x-api-key",
    "x-method-override",
    "x-real-ip",
];
const DENIED_REQUEST_HEADER_PREFIXES: &[&str] = &[
    "proxy-",
    "x-forwarded-",
    "x-http-method",
    "x-original-",
    "x-rewrite-",
];

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SecretSlot {
    pub id: String,
    pub label: String,
    /// Exact HTTPS origins, each also in `networkOrigins`.
    pub origins: Vec<String>,
    pub header: String,
    /// `""` sends the raw value; otherwise `<scheme> <value>`.
    pub scheme: String,
    /// Empty allows every method `host.request` sends.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub methods: Vec<String>,
    /// Directory prefixes ending in `/`; empty allows every path.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path_prefixes: Vec<String>,
    /// Lowercase names of the request headers the plugin may set, besides
    /// the few every slot allows.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub request_headers: Vec<String>,
}

impl SecretSlot {
    /// SHA-256 of the slot's authority. Label, list order and header case are
    /// not authority; any other change, narrowing included, changes it.
    pub fn policy_hash(&self) -> String {
        let sorted = |items: &[String]| {
            let mut items = items.to_vec();
            items.sort();
            items
        };
        let mut digest = Sha256::new();
        let mut field = |bytes: &[u8]| {
            digest.update((bytes.len() as u64).to_be_bytes());
            digest.update(bytes);
        };
        field(b"buzz.secret-slot-policy.v1");
        for list in [
            sorted(&self.origins),
            vec![self.header.to_ascii_lowercase(), self.scheme.clone()],
            sorted(&self.methods),
            sorted(&self.path_prefixes),
        ] {
            field(&(list.len() as u64).to_be_bytes());
            for item in &list {
                field(item.as_bytes());
            }
        }
        // Hashed only when declared, so a slot without any keeps its digest.
        for header in sorted(&self.request_headers) {
            field(header.as_bytes());
        }
        hex::encode(digest.finalize())
    }

    /// Whether the plugin may set request header `name`, in lowercase, on a
    /// request that carries this slot's credential.
    pub fn allows_request_header(&self, name: &str) -> bool {
        BASE_REQUEST_HEADERS.contains(&name) || self.request_headers.iter().any(|h| h == name)
    }
}

fn token(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// An absolute directory path with one spelling: servers decode escapes,
/// backslashes, dot segments and `;` path parameters differently, so none
/// are accepted.
fn valid_path_prefix(prefix: &str) -> bool {
    prefix.len() <= MAX_PATH_PREFIX_BYTES
        && prefix.starts_with('/')
        && prefix.ends_with('/')
        && !prefix.contains("//")
        && prefix
            .bytes()
            .all(|b| b.is_ascii_graphic() && !b"%\\?#;".contains(&b))
        && !prefix.split('/').any(|part| matches!(part, "." | ".."))
}

fn declarable_header(name: &str) -> bool {
    !name.is_empty()
        && token(name)
        && !name.bytes().any(|b| b.is_ascii_uppercase())
        && !DENIED_REQUEST_HEADERS.contains(&name)
        && !DENIED_REQUEST_HEADER_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

fn unique(items: &[String], valid: impl Fn(&str) -> bool) -> bool {
    let mut seen = HashSet::new();
    items.iter().all(|item| valid(item) && seen.insert(item))
}

pub(crate) fn validate(host: &HostGrants) -> Result<()> {
    if host.secrets.len() > MAX_SLOTS {
        return Err("Too many host declarations".into());
    }
    let mut ids = HashSet::new();
    let mut labels = HashSet::new();
    for slot in &host.secrets {
        if valid_id(&slot.id).is_err()
            || !ids.insert(&slot.id)
            || slot.label.trim() != slot.label
            || slot.label.is_empty()
            || slot.label.len() > MAX_LABEL_BYTES
            || slot.label.chars().any(char::is_control)
            || !labels.insert(&slot.label)
            || slot.origins.is_empty()
            || slot.origins.len() > MAX_ORIGINS
            // Declared origins are already exact HTTPS origins without userinfo.
            || !unique(&slot.origins, |origin| {
                host.network_origins.iter().any(|declared| declared == origin)
            })
            || !HEADERS.contains(&slot.header.to_ascii_lowercase().as_str())
            || slot.scheme.len() > MAX_SCHEME_BYTES
            || !token(&slot.scheme)
            || !unique(&slot.methods, |method| METHODS.contains(&method))
            || slot.path_prefixes.len() > MAX_PATH_PREFIXES
            || !unique(&slot.path_prefixes, valid_path_prefix)
            || slot.request_headers.len() > MAX_REQUEST_HEADERS
            || !unique(&slot.request_headers, declarable_header)
        {
            return Err("Invalid secret slot declaration".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::Manifest;
    use serde_json::{json, Value};

    const ORIGINS: [&str; 2] = ["https://a.example.com", "https://b.example.com"];

    fn manifest(slots: Value) -> Value {
        json!({
            "id": "example.slots", "name": "Slots", "apiVersion": 1,
            "host": { "commands": [], "networkOrigins": ORIGINS, "secrets": slots }
        })
    }
    fn slot() -> Value {
        json!({
            "id": "api-key", "label": "Example key", "origins": [ORIGINS[0]],
            "header": "Authorization", "scheme": "Bearer"
        })
    }
    fn with(changes: Value) -> Value {
        let mut slot = slot();
        for (key, value) in changes.as_object().unwrap() {
            slot[key] = value.clone();
        }
        slot
    }
    fn parse(value: &Value) -> std::result::Result<Manifest, String> {
        let manifest: Manifest =
            serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
        manifest.validate()?;
        Ok(manifest)
    }
    fn hash(slot: Value) -> String {
        parse(&manifest(json!([slot])))
            .unwrap()
            .host
            .unwrap()
            .secrets[0]
            .policy_hash()
    }

    #[test]
    fn accepts_and_round_trips_declared_slots() {
        let restricted = with(json!({
            "id": "raw", "label": "Raw key", "origins": ORIGINS, "header": "x-api-key",
            "scheme": "", "methods": ["POST", "GET"], "pathPrefixes": ["/v1/", "/"],
            "requestHeaders": ["x-example-version", "idempotency-key"]
        }));
        let declared = manifest(json!([slot(), restricted]));
        let parsed = parse(&declared).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), declared);
        let old = json!({"id": "example.slots", "name": "Slots", "apiVersion": 1, "host": {}});
        assert!(parse(&old).unwrap().host.unwrap().secrets.is_empty());
        assert!(!serde_json::to_string(&parse(&old).unwrap())
            .unwrap()
            .contains("secrets"));
    }

    #[test]
    fn refuses_slots_outside_their_bounds() {
        let long = format!("/{}/", "a".repeat(255));
        for invalid in [
            with(json!({"id": "Bad"})),
            with(json!({"label": ""})),
            with(json!({"label": " padded"})),
            with(json!({"label": "x".repeat(81)})),
            with(json!({"label": "line\nbreak"})),
            with(json!({"origins": []})),
            with(json!({"origins": ["https://c.example.com"]})),
            with(json!({"origins": ["https://a.example.com/"]})),
            with(json!({"origins": [ORIGINS[0], ORIGINS[0]]})),
            with(json!({"header": "cookie"})),
            with(json!({"scheme": "Bearer token"})),
            with(json!({"scheme": "a".repeat(33)})),
            with(json!({"methods": ["post"]})),
            with(json!({"methods": ["OPTIONS"]})),
            with(json!({"methods": ["GET", "GET"]})),
            with(json!({"pathPrefixes": ["/v1/", "/v1/"]})),
            with(json!({"pathPrefixes": [long]})),
            with(json!({"requestHeaders": ["X-Example"]})),
            with(json!({"requestHeaders": ["x-example", "x-example"]})),
            with(json!({"requestHeaders": ["range"]})),
            with(json!({"requestHeaders": ["authorization"]})),
            with(json!({"requestHeaders": ["x-http-method-override"]})),
            with(json!({"requestHeaders": ["x-forwarded-host"]})),
            with(json!({"requestHeaders": ["x-original-url"]})),
            with(json!({"value": "secret"})),
        ] {
            assert!(
                parse(&manifest(json!([invalid.clone()]))).is_err(),
                "{invalid}"
            );
        }
        assert!(parse(&manifest(json!([slot(), with(json!({"label": "Other"}))]))).is_err());
        assert!(parse(&manifest(json!([slot(), with(json!({"id": "other"}))]))).is_err());
        let many: Vec<Value> = (0..17)
            .map(|n| with(json!({"id": format!("key-{n}"), "label": format!("Key {n}")})))
            .collect();
        assert!(parse(&manifest(json!(many))).is_err());
    }

    #[test]
    fn path_prefixes_have_one_unambiguous_spelling() {
        for valid in ["/", "/v1/", "/api/v1.2/items/"] {
            assert!(
                parse(&manifest(json!([with(json!({"pathPrefixes": [valid]}))]))).is_ok(),
                "{valid}"
            );
        }
        for invalid in [
            "", "v1/", "/v1", "//", "/v1//", "/./", "/v1/../", "/%2e%2e/", "/v1%2F/", "/v1\\/",
            "/v1/?a/", "/v1/#a/", "/v 1/", "/café/", "/v1;a/", "/v1/;/",
        ] {
            assert!(
                parse(&manifest(json!([with(json!({"pathPrefixes": [invalid]}))]))).is_err(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn policy_hash_follows_authority_not_presentation() {
        let base = hash(with(json!({
            "origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"]
        })));
        // Saved credentials use this digest across releases.
        assert_eq!(
            base,
            "2128f1e8aa0443ad7983a2cf6c37edbda58daef425e45e71da94a3086872a0e4"
        );
        for same in [
            json!({"origins": [ORIGINS[1], ORIGINS[0]], "methods": ["POST", "GET"],
                   "pathPrefixes": ["/b/", "/a/"]}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"],
                   "header": "authorization", "label": "Renamed"}),
        ] {
            assert_eq!(hash(with(same.clone())), base, "{same}");
        }
        for changed in [
            json!({"origins": [ORIGINS[0]], "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"]}),
            json!({"origins": ORIGINS, "methods": ["GET"], "pathPrefixes": ["/a/", "/b/"]}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/"]}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"]}),
            json!({"origins": ORIGINS, "pathPrefixes": ["/a/", "/b/"]}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"],
                   "header": "X-API-Key"}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"],
                   "scheme": ""}),
            json!({"origins": ORIGINS, "methods": ["GET", "POST"], "pathPrefixes": ["/a/", "/b/"],
                   "requestHeaders": ["x-example-version"]}),
        ] {
            assert_ne!(hash(with(changed.clone())), base, "{changed}");
        }
    }
}
