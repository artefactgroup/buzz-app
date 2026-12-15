//! Distinct plugin authority grants. Granted calls go to the adapter origin
//! with the native session as a Bearer token; the renderer never sees it.
use super::FederatedIdentity;
use crate::{with_manager, PluginManager};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
};

#[derive(Default)]
pub(crate) struct Registrations(Mutex<HashMap<String, (String, String)>>);
impl Registrations {
    pub(crate) fn retire(&self, id: &str) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|_, (plugin, _)| plugin != id);
    }
    pub(crate) fn clear(&self) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }
}
#[derive(Deserialize)]
#[cfg_attr(test, derive(Default))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    path: String,
    #[serde(default = "method")]
    method: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    body: Option<String>,
    /// To the server's Apps Platform control plane instead of its API, as
    /// `bl apps` calls it: the bundled Builderlab plugin's Apps tools only.
    #[serde(default)]
    apps: bool,
    timeout_ms: Option<u64>,
    /// An Apps deploy: this archive, POSTed as a multipart form.
    upload: Option<Upload>,
    /// With the session of the sign-in server for this community
    /// (`server_for`) instead of the build's Builderlab: the bundled
    /// Builderlab and Webhooks plugins' API calls only, never Apps.
    relay: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Upload {
    /// The form field it is sent as.
    field: String,
    /// An absolute path to a regular `.tar.gz` file under the home directory.
    path: String,
    /// The file name the form gives it.
    name: String,
    content_type: String,
}
/// The plugin whose Apps tools may reach the Apps Platform, and whose API
/// calls may name a community's sign-in server. Its id is reserved, so no
/// installed plugin can claim it.
const APPS_PLUGIN: (&str, &str) = ("block.builderlab", "bundled");
/// The bundled Webhooks plugin, whose granted routes may also name a
/// community's sign-in server: an integration's source agent belongs to the
/// server of the community it posts in, and a card's action runs there. Its
/// id is reserved too.
const WEBHOOKS_PLUGIN: (&str, &str) = ("buzz.webhooks", "bundled");
fn method() -> String {
    "GET".into()
}

#[tauri::command]
pub(crate) async fn federated_identity_register(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, FederatedIdentity>,
    registrations: tauri::State<'_, Registrations>,
    id: String,
    revision: String,
    registration: String,
) -> Result<(), String> {
    uuid::Uuid::parse_str(&registration).map_err(|_| "Invalid plugin registration")?;
    let owner = (id.clone(), revision.clone());
    {
        let mut live = registrations
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if live.len() >= 128 || live.contains_key(&registration) {
            return Err("Plugin registration unavailable".into());
        }
        // Reserve before awaiting admission. Unload may remove this reservation,
        // and no completed admission can resurrect it.
        live.insert(registration.clone(), owner.clone());
    }
    let admitted = async {
        let grants =
            with_manager(manager, move |manager| manager.host_grants(&id, &revision)).await?;
        let grant = grants
            .federated_identity
            .ok_or("Plugin has no authenticated authority grant")?;
        if host.0.config.as_ref().map(|config| config.id.as_str()) != Some(grant.authority.as_str())
        {
            return Err("Plugin authority is not configured".into());
        }
        if registrations
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&registration)
            != Some(&owner)
        {
            return Err("Plugin registration retired".into());
        }
        Ok::<_, String>(())
    }
    .await;
    if let Err(error) = admitted {
        registrations
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&registration);
        return Err(error);
    }
    Ok(())
}
#[tauri::command]
pub(crate) fn federated_identity_unregister(
    registrations: tauri::State<'_, Registrations>,
    registration: String,
) {
    registrations
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&registration);
}
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri passes each IPC field as an argument.
pub(crate) async fn federated_identity_request(
    manager: tauri::State<'_, PluginManager>,
    host: tauri::State<'_, FederatedIdentity>,
    registrations: tauri::State<'_, Registrations>,
    id: String,
    revision: String,
    registration: String,
    session: String,
    request: Request,
) -> Result<crate::host_request::HostResponse, String> {
    let live = || {
        registrations
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&registration)
            == Some(&(id.clone(), revision.clone()))
    };
    if !live() {
        return Err("Plugin registration retired".into());
    }
    let (plugin, artifact) = (id.clone(), revision.clone());
    let grants = with_manager(manager, move |manager| {
        manager.host_grants(&plugin, &artifact)
    })
    .await?;
    let grant = grants
        .federated_identity
        .ok_or("Plugin has no authenticated authority grant")?;
    let config = host
        .0
        .config
        .as_ref()
        .ok_or("Federated identity is not configured")?;
    if grant.authority != config.id {
        return Err("Plugin authority mismatch".into());
    }
    let (server, destination) = match &request.relay {
        None if request.apps => (
            host.inner().clone(),
            apps_destination(config, (&id, &revision), &request)?,
        ),
        None => (host.inner().clone(), validate(config, &grant, &request)?),
        Some(relay) => {
            community_destination(host.inner(), (&id, &revision), relay, &grant, &request)?
        }
    };
    if !live() {
        return Err("Plugin registration retired".into());
    }
    // Only the account the caller started under may answer: a session
    // replaced since then refuses instead of acting for the new account.
    let (auth, current) = server
        .authorization()
        .ok_or("Sign in to your community first")?;
    if current != session {
        return Err("Federated session changed".into());
    }
    // A refusal here (including 401) belongs to this call only. Only the
    // adapter's session and assertion routes decide that the session ended,
    // so a 401 asks the session route once.
    let home = dirs::home_dir();
    let response = if auth.key.is_some() {
        forward_bound(destination, &auth, request).await?
    } else {
        forward(destination, &auth.token, request, home.as_deref()).await?
    };
    // Only the adapter's session route ends the session; an Apps refusal is
    // checked there too.
    if response.status == 401 {
        server.recheck(&session).await;
    }
    Ok(response)
}
async fn forward_bound(
    destination: url::Url,
    auth: &super::SessionAuthorization,
    request: Request,
) -> Result<crate::host_request::HostResponse, String> {
    let base = auth.config.api_base_path.trim_end_matches('/');
    let allowed = match request.method.as_str() {
        "GET" => destination.path() == format!("{base}/v1/auth/me"),
        "POST" => {
            ["current", "challenge", "verify", "delete"]
                .iter()
                .any(|action| {
                    destination.path() == format!("{base}/v1/buzz/nostr-identities/{action}")
                })
                || destination.path() == format!("{base}/v1/buzz/nsec-backups/status")
        }
        _ => false,
    };
    if !allowed || request.apps || request.upload.is_some() {
        return Err("This operation does not support a device-bound session".into());
    }
    let method =
        reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| "Invalid API method")?;
    let mut native = super::protocol::client()?.request(method.clone(), destination.clone());
    for (name, value) in &request.headers {
        native = native.header(name, value);
    }
    let signed = auth
        .authorize(native, method.as_str(), &destination)
        .await?
        .build()
        .map_err(|_| "Invalid API request")?;
    crate::host_request::send_request(
        destination,
        method,
        signed.headers().clone(),
        request.body,
        crate::host_request::request_deadline(request.timeout_ms)?,
    )
    .await
}
async fn forward(
    destination: url::Url,
    token: &str,
    request: Request,
    home: Option<&std::path::Path>,
) -> Result<crate::host_request::HostResponse, String> {
    let method =
        reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| "Invalid API method")?;
    let deadline = crate::host_request::request_deadline(request.timeout_ms)?;
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in &request.headers {
        headers.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| "Invalid API header")?,
            reqwest::header::HeaderValue::from_str(value).map_err(|_| "Invalid API header")?,
        );
    }
    // The Apps gateway takes the same session under its own scheme and
    // exchanges it for the control plane's token.
    let scheme = if request.apps { "BBIdentity" } else { "Bearer" };
    let mut bearer = reqwest::header::HeaderValue::from_str(&format!("{scheme} {token}"))
        .map_err(|_| "Invalid session")?;
    bearer.set_sensitive(true);
    headers.insert(reqwest::header::AUTHORIZATION, bearer);
    let Some(upload) = request.upload else {
        return crate::host_request::send_request(
            destination,
            method,
            headers,
            request.body,
            deadline,
        )
        .await;
    };
    let path = crate::host_request::archive_path(&upload.path, home)?;
    let operation = async {
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|_| "Could not read the upload file")?;
        if bytes.len() as u64 > crate::host_request::MAX_UPLOAD_BYTES {
            return Err("The upload file is too large".into());
        }
        let (content_type, body) = crate::host_request::multipart(
            &BTreeMap::new(),
            &upload.field,
            &upload.name,
            &upload.content_type,
            &bytes,
        )?;
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_str(&content_type).map_err(|_| "Invalid upload")?,
        );
        let post = crate::host_request::client(false)?
            .post(destination)
            .headers(headers)
            .body(body)
            .timeout(crate::host_request::UPLOAD_DEADLINE);
        crate::host_request::read_response(post).await
    };
    tokio::time::timeout(crate::host_request::UPLOAD_DEADLINE, operation)
        .await
        .map_err(|_| "Upload timed out")?
}
/// An Apps call's destination: from the bundled Builderlab plugin only, under
/// `/v1/agent/` on the Apps control plane of the server whose session it is.
fn apps_destination(
    config: &super::config::Config,
    plugin: (&str, &str),
    request: &Request,
) -> Result<url::Url, String> {
    if plugin != APPS_PLUGIN {
        return Err("Authenticated operation is not granted".into());
    }
    let base = buzzodz_plugins::apps_control_plane(&config.identity_origin)
        .ok_or("This server has no Apps Platform")?;
    let path = &request.path;
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    if path.len() > 2048
        || !route.starts_with("/v1/agent/")
        || !super::config::canonical_path(route)
        || query.contains(['#', '%'])
        || query.chars().any(|c| c.is_whitespace() || c.is_control())
        || request.body.is_some() && request.upload.is_some()
        || request.upload.is_some() && request.method != "POST"
    {
        return Err("Authenticated operation is not granted".into());
    }
    let destination = url::Url::parse(base)
        .and_then(|base| base.join(path))
        .map_err(|_| "Invalid API destination")?;
    if destination.origin().ascii_serialization() != base || destination.path() != route {
        return Err("Invalid API destination".into());
    }
    check_headers(request)?;
    Ok(destination)
}
/// A Builderlab API call with the session of the sign-in server for `relay`:
/// the same granted routes, under that server's API base path.
fn community_destination(
    host: &FederatedIdentity,
    plugin: (&str, &str),
    relay: &str,
    grant: &buzzodz_plugins::FederatedIdentityGrant,
    request: &Request,
) -> Result<(FederatedIdentity, url::Url), String> {
    let first = host
        .config()
        .ok_or("Federated identity is not configured")?;
    if (plugin != APPS_PLUGIN && plugin != WEBHOOKS_PLUGIN) || request.apps {
        return Err("Authenticated operation is not granted".into());
    }
    let server = host.server_for(&super::config::canonical_relay(relay)?)?;
    let config = server
        .config()
        .ok_or("Federated identity is not configured")?;
    let grant = buzzodz_plugins::FederatedIdentityGrant {
        authority: config.id.clone(),
        operations: grant
            .operations
            .iter()
            .filter_map(|op| {
                let route = op.path.strip_prefix(&first.api_base_path)?;
                Some(buzzodz_plugins::AuthenticatedOperation {
                    method: op.method.clone(),
                    path: format!("{}{route}", config.api_base_path),
                })
            })
            .collect(),
    };
    let destination = validate(config, &grant, request)?;
    Ok((server, destination))
}
fn validate(
    config: &super::config::Config,
    grant: &buzzodz_plugins::FederatedIdentityGrant,
    request: &Request,
) -> Result<url::Url, String> {
    let path = &request.path;
    if path.len() > 2048
        || !super::config::canonical_path(path)
        || path.contains('%')
        || !path.starts_with(&config.api_base_path)
        || !grant
            .operations
            .iter()
            .any(|op| op.path == *path && op.method == request.method)
    {
        return Err("Authenticated operation is not granted".into());
    }
    let destination = url::Url::parse(&config.identity_origin)
        .and_then(|base| base.join(path))
        .map_err(|_| "Invalid API destination")?;
    if destination.origin().ascii_serialization() != config.identity_origin {
        return Err("Invalid API destination".into());
    }
    if request.upload.is_some() {
        return Err("Authenticated operation is not granted".into());
    }
    for route in [
        "/v1/login/start",
        "/v1/login/exchange",
        "/v1/session",
        "/v1/identity/assertions",
    ] {
        if destination.path() == config.endpoint(route).path() {
            return Err("Adapter endpoints are reserved".into());
        }
    }
    check_headers(request)?;
    Ok(destination)
}
/// Bounds a request and refuses the headers only native may set.
fn check_headers(request: &Request) -> Result<(), String> {
    if request
        .body
        .as_ref()
        .is_some_and(|body| body.len() > 1024 * 1024)
        || request.headers.len() > 32
        || request
            .headers
            .iter()
            .map(|(key, value)| key.len() + value.len())
            .sum::<usize>()
            > 8192
    {
        return Err("Authenticated request is too large".into());
    }
    for (name, value) in &request.headers {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| "Invalid API header")?;
        if matches!(
            name.as_str(),
            "authorization"
                | "dpop"
                | "nostr-authorization"
                | "nostr-federated-identity"
                | "x-bb-session-credential"
                | "cookie"
                | "host"
                | "connection"
                | "keep-alive"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "content-length"
        ) || name.as_str().starts_with("proxy-")
        {
            return Err("Authenticated header is reserved".into());
        }
        reqwest::header::HeaderValue::from_str(value).map_err(|_| "Invalid API header")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager as _;
    #[tokio::test]
    async fn native_grants_require_current_enabled_artifact_and_live_registration() {
        let temp = tempfile::tempdir().unwrap();
        let manager =
            buzzodz_plugins::Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        std::fs::write(source.join("manifest.json"), r#"{"id":"example.fi","name":"Example","apiVersion":1,"host":{"networkOrigins":["https://identity.example"],"federatedIdentity":{"authority":"test","operations":[{"method":"GET","path":"/api/list"}]}}}"#).unwrap();
        buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
            .unwrap();
        let revision = manager
            .install(&source)
            .unwrap()
            .plugins
            .into_iter()
            .find(|p| p.manifest.id == "example.fi")
            .unwrap()
            .revision;
        let host =
            super::super::tests::host(std::sync::Arc::new(super::super::tests::Memory::default()));
        let app = tauri::test::mock_builder()
            .manage(crate::PluginManager(Ok(manager.clone())))
            .manage(host)
            .manage(Registrations::default())
            .build(crate::app_context())
            .unwrap();
        let register = |revision: String, registration: String| {
            federated_identity_register(
                app.state(),
                app.state(),
                app.state(),
                "example.fi".into(),
                revision,
                registration,
            )
        };
        let token = uuid::Uuid::new_v4().to_string();
        assert!(register(revision.clone(), token.clone()).await.is_err());
        manager.change("enable", "example.fi").unwrap();
        assert!(register("stale".into(), token.clone()).await.is_err());
        register(revision.clone(), token.clone()).await.unwrap();
        let request = |path: &str, headers: BTreeMap<String, String>| {
            federated_identity_request(
                app.state(),
                app.state(),
                app.state(),
                "example.fi".into(),
                revision.clone(),
                token.clone(),
                String::new(),
                Request {
                    path: path.into(),
                    method: "GET".into(),
                    headers,
                    body: None,
                    ..Request::default()
                },
            )
        };
        // Reaching this refusal proves all admission guards passed; with no
        // session nothing is sent.
        assert!(request("/api/list", BTreeMap::new())
            .await
            .unwrap_err()
            .contains("Sign in"));
        assert!(request("/api/other", BTreeMap::new())
            .await
            .unwrap_err()
            .contains("not granted"));
        for header in [
            "Authorization",
            "Nostr-Federated-Identity",
            "X-BB-Session-Credential",
            "Cookie",
        ] {
            assert!(request(
                "/api/list",
                BTreeMap::from([(header.into(), "Bearer fixture".into())])
            )
            .await
            .unwrap_err()
            .contains("reserved"));
        }
        {
            let host = app.state::<FederatedIdentity>();
            let mut state = host.state();
            let session = super::super::tests::record();
            state.snapshot.revision = session.record.revision.clone();
            state.session = Some(session);
        }
        // A call started under another session revision never gets its token.
        assert!(request("/api/list", BTreeMap::new())
            .await
            .unwrap_err()
            .contains("changed"));
        app.state::<Registrations>().retire("example.fi");
        assert!(request("/api/list", BTreeMap::new())
            .await
            .unwrap_err()
            .contains("retired"));
        register(revision.clone(), token.clone()).await.unwrap();
        manager.change("disable", "example.fi").unwrap();
        assert!(request("/api/list", BTreeMap::new()).await.is_err());
    }
    #[tokio::test]
    async fn a_granted_401_asks_the_session_route_once_before_answering() {
        use super::super::tests::{adapter_with_status, at_adapter, record, Memory};
        let temp = tempfile::tempdir().unwrap();
        let manager =
            buzzodz_plugins::Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        std::fs::write(source.join("manifest.json"), r#"{"id":"example.fi","name":"Example","apiVersion":1,"host":{"federatedIdentity":{"authority":"test","operations":[{"method":"GET","path":"/api/list"}]}}}"#).unwrap();
        buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
            .unwrap();
        let revision = manager
            .install(&source)
            .unwrap()
            .plugins
            .into_iter()
            .find(|p| p.manifest.id == "example.fi")
            .unwrap()
            .revision;
        manager.change("enable", "example.fi").unwrap();
        let (base, server) = adapter_with_status(vec![
            (401, serde_json::json!({})),
            (401, serde_json::json!({"error":"session_expired"})),
        ])
        .await;
        let store = std::sync::Arc::new(Memory::default());
        let mut host = at_adapter(store.clone(), base.clone());
        // Plain loopback wire fixture only, as `at_adapter` is.
        std::sync::Arc::get_mut(&mut host.0)
            .unwrap()
            .config
            .as_mut()
            .unwrap()
            .identity_origin = url::Url::parse(&base)
            .unwrap()
            .origin()
            .ascii_serialization();
        let session = record();
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        {
            let mut state = host.state();
            state.snapshot.revision = session.record.revision.clone();
            state.snapshot.status = super::super::Status::SignedIn;
            state.session = Some(session.clone());
        }
        let app = tauri::test::mock_builder()
            .manage(crate::PluginManager(Ok(manager)))
            .manage(host)
            .manage(Registrations::default())
            .build(crate::app_context())
            .unwrap();
        let token = uuid::Uuid::new_v4().to_string();
        federated_identity_register(
            app.state(),
            app.state(),
            app.state(),
            "example.fi".into(),
            revision.clone(),
            token.clone(),
        )
        .await
        .unwrap();
        let response = federated_identity_request(
            app.state(),
            app.state(),
            app.state(),
            "example.fi".into(),
            revision,
            token,
            session.record.revision.clone(),
            Request {
                path: "/api/list".into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                body: None,
                ..Request::default()
            },
        )
        .await
        .unwrap();
        // The caller still gets its own 401; the adapter ended the session.
        assert_eq!(response.status, 401);
        let host = app.state::<FederatedIdentity>();
        assert!(!host.current(&session.record.revision));
        assert!(host.snapshot().status == super::super::Status::ReauthenticationRequired);
        let seen = server.await.unwrap();
        assert_eq!(seen[0].target, "GET /api/list HTTP/1.1");
        assert_eq!(seen[1].target, "GET /mount/v1/session HTTP/1.1");
    }
    #[tokio::test]
    async fn forwarding_adds_only_the_native_bearer_and_returns_refusals() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 4096];
            let count = socket.read(&mut buffer).unwrap();
            let text = String::from_utf8_lossy(&buffer[..count]).to_lowercase();
            socket
                .write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 2\r\n\r\n{}")
                .unwrap();
            text
        });
        let token = uuid::Uuid::new_v4().to_string();
        let response = forward(
            url::Url::parse(&format!("http://{address}/api/v1/buzz/communities/list")).unwrap(),
            &token,
            Request {
                path: "/api/v1/buzz/communities/list".into(),
                method: "POST".into(),
                headers: BTreeMap::from([("content-type".into(), "application/json".into())]),
                body: Some("{}".into()),
                ..Request::default()
            },
            None,
        )
        .await
        .unwrap();
        // A 401 comes back as this call's response, not as a session change.
        assert_eq!(serde_json::to_value(&response).unwrap()["status"], 401);
        let sent = server.join().unwrap();
        assert!(sent.starts_with("post /api/v1/buzz/communities/list "));
        assert!(sent.contains(&format!("authorization: bearer {token}")));
        assert!(!sent.contains("cookie") && !sent.contains("x-bb-"));
    }

    #[test]
    fn community_calls_use_that_communitys_server_from_its_two_plugins_only() {
        use super::super::config::Config;
        let first = Config::parse(r#"{"version":1,"id":"test","identityOrigin":"https://identity.example","adapterBase":"https://identity.example","apiBasePath":"/api/","communityHosts":["relay.example"]}"#).unwrap();
        let peer = Config::parse(r#"{"version":1,"id":"peer","identityOrigin":"https://peer.example","adapterBase":"https://peer.example/goose","apiBasePath":"/goose/","communityHosts":["*.peer.example"]}"#).unwrap();
        let peer = FederatedIdentity::with_store(
            Some(peer),
            String::new(),
            String::new(),
            std::sync::Arc::new(super::super::tests::Memory::default()),
        );
        let host = super::super::tests::with_customers(first, vec![peer], false);
        let grant = buzzodz_plugins::FederatedIdentityGrant {
            authority: "test".into(),
            operations: vec![buzzodz_plugins::AuthenticatedOperation {
                method: "GET".into(),
                path: "/api/list".into(),
            }],
        };
        let call = |plugin, relay: &str, path: &str, apps: bool| {
            let request = Request {
                path: path.into(),
                method: "GET".into(),
                apps,
                relay: Some(relay.into()),
                ..Request::default()
            };
            community_destination(&host, plugin, relay, &grant, &request).map(
                |(server, destination)| {
                    (server.config().unwrap().id.clone(), destination.to_string())
                },
            )
        };
        // The granted route, under the peer's API base path, with its session.
        assert_eq!(
            call(APPS_PLUGIN, "wss://team.peer.example", "/goose/list", false).unwrap(),
            ("peer".into(), "https://peer.example/goose/list".into())
        );
        assert_eq!(
            call(
                WEBHOOKS_PLUGIN,
                "wss://team.peer.example",
                "/goose/list",
                false
            )
            .unwrap(),
            ("peer".into(), "https://peer.example/goose/list".into())
        );
        // A community no other server covers stays with the build's.
        assert_eq!(
            call(APPS_PLUGIN, "wss://other.example", "/api/list", false).unwrap(),
            ("test".into(), "https://identity.example/api/list".into())
        );
        for (plugin, relay, path, apps) in [
            // Only the granted routes, rebased: not the first server's path.
            (APPS_PLUGIN, "wss://team.peer.example", "/api/list", false),
            (
                APPS_PLUGIN,
                "wss://team.peer.example",
                "/goose/other",
                false,
            ),
            // Never another plugin, nor Apps.
            (
                ("example.fi", "bundled"),
                "wss://team.peer.example",
                "/goose/list",
                false,
            ),
            (
                APPS_PLUGIN,
                "wss://team.peer.example",
                "/v1/agent/contract",
                true,
            ),
            (
                WEBHOOKS_PLUGIN,
                "wss://team.peer.example",
                "/goose/other",
                false,
            ),
            (
                ("buzz.webhooks", "installed"),
                "wss://team.peer.example",
                "/goose/list",
                false,
            ),
            (
                WEBHOOKS_PLUGIN,
                "wss://team.peer.example",
                "/v1/agent/contract",
                true,
            ),
            // Only a secure community origin.
            (APPS_PLUGIN, "ws://team.peer.example", "/goose/list", false),
        ] {
            assert!(call(plugin, relay, path, apps).is_err(), "{relay}{path}");
        }
    }
    fn apps_request(path: &str) -> Request {
        Request {
            path: path.into(),
            method: "GET".into(),
            apps: true,
            ..Request::default()
        }
    }
    #[test]
    fn apps_calls_reach_only_the_servers_control_plane_from_builderlab() {
        let config = super::super::config::Config::parse(r#"{"version":1,"id":"bb-public","identityOrigin":"https://app.builderlab.xyz","adapterBase":"https://app.builderlab.xyz/api/goose","apiBasePath":"/api/goose/","communityHosts":["*.communities.buzz.xyz"]}"#).unwrap();
        let destination = |plugin, request: &Request| apps_destination(&config, plugin, request);
        assert_eq!(
            destination(
                APPS_PLUGIN,
                &apps_request("/v1/agent/apps/a1/ready?version_id=v1")
            )
            .unwrap()
            .as_str(),
            "https://compose-ctrl.builderlab.xyz/v1/agent/apps/a1/ready?version_id=v1"
        );
        // Another plugin, even one granted this authority, never sends the
        // session to the Apps Platform.
        for plugin in [("example.fi", "rev"), ("block.builderlab", "rev")] {
            assert!(destination(plugin, &apps_request("/v1/agent/contract")).is_err());
        }
        for path in [
            "/v1/auth/me",
            "/v1/agent/../auth/me",
            "/v1/agent//contract",
            "/v1/agent/%2e%2e/x",
            "//evil.example/v1/agent/contract",
            "/v1/agent/contract#x",
            "/v1/agent/contract?a=%2F",
        ] {
            assert!(
                destination(APPS_PLUGIN, &apps_request(path)).is_err(),
                "{path}"
            );
        }
        let mut reserved = apps_request("/v1/agent/contract");
        reserved.headers = BTreeMap::from([("Authorization".into(), "BBIdentity x".into())]);
        assert!(destination(APPS_PLUGIN, &reserved)
            .unwrap_err()
            .contains("reserved"));
        let upload = || Upload {
            field: "artifact".into(),
            path: "/tmp/a.tar.gz".into(),
            name: "artifact.tar.gz".into(),
            content_type: "application/gzip".into(),
        };
        let mut get = apps_request("/v1/agent/apps/a1/deploy");
        get.upload = Some(upload());
        assert!(destination(APPS_PLUGIN, &get).is_err());
        // Uploads are Apps deploys only, never an API route.
        let mut api = apps_request("/api/goose/v1/auth/me");
        (api.apps, api.method, api.upload) = (false, "POST".into(), Some(upload()));
        let grant = buzzodz_plugins::FederatedIdentityGrant {
            authority: "bb-public".into(),
            operations: vec![buzzodz_plugins::AuthenticatedOperation {
                method: "POST".into(),
                path: "/api/goose/v1/auth/me".into(),
            }],
        };
        assert!(validate(&config, &grant, &api).is_err());
        // A server with no Apps Platform has nowhere to send them.
        let other =
            super::super::tests::host(std::sync::Arc::new(super::super::tests::Memory::default()));
        assert!(apps_destination(
            other.0.config.as_ref().unwrap(),
            APPS_PLUGIN,
            &apps_request("/v1/agent/contract")
        )
        .unwrap_err()
        .contains("no Apps"));
    }
    #[tokio::test]
    async fn apps_calls_send_the_session_as_bbidentity_and_upload_the_archive() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut seen = Vec::new();
            let mut buffer = [0u8; 4096];
            while !String::from_utf8_lossy(&seen).contains("--\r\n") {
                let count = socket.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                seen.extend_from_slice(&buffer[..count]);
            }
            socket
                .write_all(b"HTTP/1.1 202 Accepted\r\ncontent-length: 2\r\n\r\n{}")
                .unwrap();
            String::from_utf8_lossy(&seen).into_owned()
        });
        let home = tempfile::tempdir().unwrap();
        let home = dunce::canonicalize(home.path()).unwrap();
        let archive = home.join("artifact.tar.gz");
        std::fs::write(&archive, b"archive-bytes").unwrap();
        let mut request = apps_request("/v1/agent/apps/a1/deploy");
        request.method = "POST".into();
        request.headers =
            BTreeMap::from([("X-Hotpod-Agent-Client-Version".into(), "0.2.0".into())]);
        request.upload = Some(Upload {
            field: "artifact".into(),
            path: archive.to_str().unwrap().into(),
            name: "artifact.tar.gz".into(),
            content_type: "application/gzip".into(),
        });
        let response = forward(
            url::Url::parse(&format!("http://{address}/v1/agent/apps/a1/deploy")).unwrap(),
            "fixture-session-token",
            request,
            Some(&home),
        )
        .await
        .unwrap();
        assert_eq!(response.status, 202);
        let sent = server.join().unwrap();
        let lower = sent.to_lowercase();
        assert!(lower.starts_with("post /v1/agent/apps/a1/deploy "));
        assert!(lower.contains("authorization: bbidentity fixture-session-token"));
        assert!(lower.contains("x-hotpod-agent-client-version: 0.2.0"));
        assert!(lower.contains("content-type: multipart/form-data; boundary="));
        assert!(sent.contains("name=\"artifact\"; filename=\"artifact.tar.gz\""));
        assert!(sent.contains("archive-bytes"));
        // An archive outside home is never read.
        let mut outside = apps_request("/v1/agent/apps/a1/deploy");
        outside.method = "POST".into();
        outside.upload = Some(Upload {
            field: "artifact".into(),
            path: archive.to_str().unwrap().into(),
            name: "artifact.tar.gz".into(),
            content_type: "application/gzip".into(),
        });
        let elsewhere = tempfile::tempdir().unwrap();
        assert!(forward(
            url::Url::parse(&format!("http://{address}/v1/agent/apps/a1/deploy")).unwrap(),
            "fixture-session-token",
            outside,
            Some(elsewhere.path()),
        )
        .await
        .is_err());
    }
}
