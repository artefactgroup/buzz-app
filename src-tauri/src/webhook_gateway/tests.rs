//! Loopback fixtures. Production refuses loopback addresses; these tests swap
//! in a resolver and address rule so the real request path can reach a local
//! TLS server that presents a certificate for `gateway.test`.

use super::*;
use crate::relay_admin::net::{Lookup, Resolve};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ID: &str = "0f5b8f2e-3c1a-4c7e-9a43-2b6f0d1e9a11";

struct Seen {
    head: String,
    body: Vec<u8>,
}

impl Seen {
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name)
                .then(|| value.trim().to_owned())
        })
    }
    fn request_line(&self) -> Vec<&str> {
        self.head.split_whitespace().take(2).collect()
    }
}

struct Fixture {
    port: u16,
    root: reqwest::Certificate,
    seen: Arc<Mutex<Vec<Seen>>>,
}

fn reply(status: &str, content_type: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn json_reply(status: &str, body: &str) -> Vec<u8> {
    reply(status, "application/json", body)
}

async fn fixture(replies: Vec<Vec<u8>>) -> Fixture {
    let cert = rcgen::generate_simple_self_signed(vec!["gateway.test".into()]).unwrap();
    let root = reqwest::Certificate::from_der(cert.cert.der()).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![cert.cert.der().clone()],
        rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into()),
    )
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        for reply in replies {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut tls) = acceptor.accept(tcp).await else {
                continue;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            let split = loop {
                let n = tls.read(&mut chunk).await.unwrap();
                buffer.extend_from_slice(&chunk[..n]);
                if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                    break at;
                }
            };
            let mut request = Seen {
                head: String::from_utf8_lossy(&buffer[..split]).to_string(),
                body: buffer[split + 4..].to_vec(),
            };
            let length: usize = request
                .header("content-length")
                .map_or(0, |v| v.parse().unwrap());
            while request.body.len() < length {
                let n = tls.read(&mut chunk).await.unwrap();
                request.body.extend_from_slice(&chunk[..n]);
            }
            log.lock().unwrap().push(request);
            tls.write_all(&reply).await.unwrap();
            let _ = tls.shutdown().await;
        }
    });
    Fixture { port, root, seen }
}

struct Answer(Vec<IpAddr>);

impl Resolve for Answer {
    fn lookup<'a>(&'a self, _host: &'a str, port: u16) -> Lookup<'a> {
        let answers = self.0.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
        Box::pin(async move { Ok(answers) })
    }
}

fn net(fixture: &Fixture, answer: &str) -> Net {
    let mut net = Net::custom(Arc::new(Answer(vec![answer.parse().unwrap()])), |ip| {
        ip.is_loopback()
    });
    net.root = Some(fixture.root.clone());
    net
}

fn origin(fixture: &Fixture) -> Url {
    Url::parse(&format!("https://gateway.test:{}", fixture.port)).unwrap()
}

fn token_event(seen: &Seen) -> nostr::event::Event {
    let token = seen.header("authorization").unwrap();
    serde_json::from_slice(
        &STANDARD
            .decode(token.strip_prefix("Nostr ").unwrap())
            .unwrap(),
    )
    .unwrap()
}

fn tag(event: &nostr::event::Event, name: &str) -> Option<String> {
    event.tags.iter().find_map(|t| {
        let t = t.as_slice();
        (t[0] == name).then(|| t[1].clone())
    })
}

#[tokio::test]
async fn management_signs_the_exact_url_method_and_body() {
    let body = json!({ "provider": "pagerduty", "revision": 1, "secret": "s3cret & more" });
    let requests = [
        (
            "POST",
            "/v1/integrations".into(),
            Request::create_integration(&body).unwrap(),
        ),
        (
            "PUT",
            format!("/v1/integrations/{ID}"),
            Request::put_integration(ID, &body).unwrap(),
        ),
        (
            "PUT",
            format!("/v1/integrations/{ID}/secret"),
            Request::put_integration_secret(ID, &body).unwrap(),
        ),
        (
            "GET",
            format!("/v1/integrations?after={ID}"),
            Request::list_integrations(Some(ID)).unwrap(),
        ),
        (
            "POST",
            format!("/v1/integrations/{ID}/delete"),
            Request::delete_integration(ID).unwrap(),
        ),
    ];
    let fixture = fixture(vec![
        json_reply(
            "200 OK",
            r#"{"id":"a-gateway-generated-id","delivery_url":"https://gateway.test/webhooks/x"}"#,
        );
        requests.len()
    ])
    .await;
    let host = IdentityHost::fixture();
    let viewer = host.viewer().await.unwrap();
    let origin = origin(&fixture);
    let net = net(&fixture, "127.0.0.1");

    for (index, (method, path, request)) in requests.iter().enumerate() {
        let value = execute(&net, &host, &origin, request).await.unwrap();
        assert_eq!(value["id"], "a-gateway-generated-id");
        let seen = fixture.seen.lock().unwrap();
        let seen = &seen[index];
        assert_eq!(seen.request_line(), [*method, path.as_str()]);
        assert_eq!(seen.header("content-type").unwrap(), "application/json");
        if index < 3 {
            assert_eq!(serde_json::from_slice::<Value>(&seen.body).unwrap(), body);
        } else {
            assert!(seen.body.is_empty());
        }
        let event = token_event(seen);
        event.verify().unwrap();
        assert_eq!(event.kind.as_u16(), 27235);
        assert_eq!(event.pubkey.to_hex(), viewer);
        assert_eq!(
            tag(&event, "u").unwrap(),
            origin.join(path).unwrap().as_str()
        );
        assert_eq!(tag(&event, "method").unwrap(), *method);
        assert_eq!(
            tag(&event, "payload").unwrap(),
            hex::encode(Sha256::digest(&seen.body))
        );
        assert!(tag(&event, "nonce").is_some());
    }
}

#[tokio::test]
async fn a_rejection_carries_the_status_and_the_gateways_error_code() {
    let fixture = fixture(vec![
        json_reply("403 Forbidden", r#"{"error":"not_owner","detail":"x"}"#),
        json_reply("409 Conflict", r#"{"error":"stale_revision","current":4}"#),
        json_reply(
            "500 Internal Server Error",
            r#"{"error":"bad code!","current":9007199254740992}"#,
        ),
        reply("200 OK", "text/html", "<html>sign in</html>"),
        json_reply("200 OK", "[]"),
    ])
    .await;
    let host = IdentityHost::fixture();
    let net = net(&fixture, "127.0.0.1");
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(403));
    assert_eq!(failure.code.as_deref(), Some("not_owner"));
    assert_eq!(failure.current, None);
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(409));
    assert_eq!(failure.code.as_deref(), Some("stale_revision"));
    assert_eq!(failure.current, Some(4));
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(
        (failure.status, failure.code, failure.current),
        (Some(500), None, None)
    );
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!((failure.status, failure.code), (Some(200), None));
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(200));
    assert!(failure.message.contains("unexpected"));
}

#[tokio::test]
async fn a_redirect_is_refused_and_not_followed() {
    let fixture = fixture(vec![
        b"HTTP/1.1 307 Temporary Redirect\r\nlocation: /elsewhere\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_vec(),
    ])
    .await;
    let host = IdentityHost::fixture();
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&net(&fixture, "127.0.0.1"), &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!((failure.status, failure.code), (Some(307), None));
    assert_eq!(fixture.seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn production_network_policy_refuses_a_loopback_gateway_before_sending() {
    let fixture = fixture(vec![]).await;
    let host = IdentityHost::fixture();
    let origin = Url::parse(&format!("https://127.0.0.1:{}", fixture.port)).unwrap();
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&Net::system(), &host, &origin, &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, None);
    assert!(fixture.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_answer_in_a_private_range_is_refused_before_sending() {
    let fixture = fixture(vec![]).await;
    let host = IdentityHost::fixture();
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&net(&fixture, "10.0.0.7"), &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, None);
    assert!(fixture.seen.lock().unwrap().is_empty());
}

#[test]
fn a_put_builds_only_the_integration_route() {
    let origin = Url::parse("https://gateway.example.com").unwrap();
    let put = Request::put_integration(&ID.to_uppercase(), &json!({ "a": 1 }))
        .unwrap()
        .build(&origin)
        .unwrap();
    assert_eq!(
        put.url.as_str(),
        format!("https://gateway.example.com/v1/integrations/{ID}")
    );
    assert_eq!(put.body, br#"{"a":1}"#);
    let secret = Request::put_integration_secret(&ID.to_uppercase(), &json!({ "a": 1 }))
        .unwrap()
        .build(&origin)
        .unwrap();
    assert_eq!(
        secret.url.as_str(),
        format!("https://gateway.example.com/v1/integrations/{ID}/secret")
    );
}

#[test]
fn a_put_needs_a_uuid_and_a_bounded_json_object() {
    for id in [
        "",
        "../providers",
        "0f5b8f2e3c1a4c7e9a432b6f0d1e9a11",
        &format!("{ID}/x"),
        &format!("{ID}?x=1"),
    ] {
        assert!(Request::put_integration(id, &json!({})).is_err(), "{id}");
        assert!(
            Request::put_integration_secret(id, &json!({})).is_err(),
            "{id}"
        );
    }
    for body in [json!([]), json!("x"), json!(null), json!(1)] {
        assert!(Request::put_integration(ID, &body).is_err(), "{body}");
        assert!(
            Request::put_integration_secret(ID, &body).is_err(),
            "{body}"
        );
    }
    let large = json!({ "secret": "x".repeat(BODY_MAX) });
    assert!(Request::put_integration(ID, &large).is_err());
    assert!(Request::put_integration_secret(ID, &large).is_err());
}

#[test]
fn a_public_gateway_origin_is_advertised_and_others_are_not() {
    let advertised = |value: Value| {
        gateway(&json!({ "webhook_gateway_api": value }))
            .map(|origin| origin.origin().ascii_serialization())
    };
    assert_eq!(
        advertised(json!("https://hooks.example.com")).as_deref(),
        Some("https://hooks.example.com")
    );
    for bad in [
        json!("http://hooks.example.com"),
        json!("https://hooks.example.com/v1"),
        json!("https://user@hooks.example.com"),
        json!("https://10.0.0.1"),
        json!("https://localhost"),
        json!("https://127.0.0.1"),
        json!(7),
    ] {
        assert_eq!(advertised(bad.clone()), None, "{bad}");
    }
    assert!(gateway(&json!({})).is_none());
}

struct Installed {
    _root: tempfile::TempDir,
    app: tauri::App<tauri::test::MockRuntime>,
    revision: String,
}

fn installed(webhook_gateway: bool) -> Installed {
    let root = tempfile::tempdir().unwrap();
    let manager =
        buzzodz_plugins::Manager::open(Some(root.path().join("data")), "test", false).unwrap();
    let source = root.path().join("plugin");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
    std::fs::write(
        source.join("manifest.json"),
        serde_json::to_vec(&json!({
            "id": "example.gateway", "name": "Gateway fixture", "apiVersion": 1,
            "host": { "webhookGateway": webhook_gateway }
        }))
        .unwrap(),
    )
    .unwrap();
    buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
        .unwrap();
    let revision = manager
        .install(&source)
        .unwrap()
        .plugins
        .into_iter()
        .find(|p| p.manifest.id == "example.gateway")
        .unwrap()
        .revision;
    manager.change("enable", "example.gateway").unwrap();
    let app = tauri::test::mock_builder()
        .manage(crate::PluginManager(Ok(manager)))
        .manage(IdentityHost::fixture())
        .build(crate::app_context())
        .unwrap();
    Installed {
        _root: root,
        app,
        revision,
    }
}

async fn put(installed: &Installed, relay: &str) -> Result<Value, Failure> {
    use tauri::Manager as _;
    webhook_gateway_put_integration(
        installed.app.state(),
        installed.app.state(),
        "example.gateway".into(),
        installed.revision.clone(),
        relay.into(),
        ID.into(),
        json!({}),
    )
    .await
}

#[tokio::test]
async fn a_plugin_without_the_grant_is_refused_before_any_request() {
    use tauri::Manager as _;
    let relay = crate::federated_identity::testing::community(false).await;
    let served = relay.serve(vec![crate::federated_identity::testing::reply(
        "200 OK", "{}",
    )]);
    let installed = installed(false);
    let discovered = webhook_gateway_discover(
        installed.app.state(),
        "example.gateway".into(),
        installed.revision.clone(),
        relay.origin.to_string(),
    )
    .await
    .unwrap_err();
    let put = put(&installed, relay.origin.as_str()).await.unwrap_err();
    let secret = webhook_gateway_put_integration_secret(
        installed.app.state(),
        installed.app.state(),
        "example.gateway".into(),
        installed.revision.clone(),
        relay.origin.to_string(),
        ID.into(),
        json!({ "secret": "s3cret" }),
    )
    .await
    .unwrap_err();
    for failure in [discovered, put, secret] {
        assert_eq!(failure.message, "The webhook gateway is not declared");
        assert_eq!(failure.status, None);
    }
    assert!(served.received().is_empty());
}

#[tokio::test]
async fn a_relay_without_a_gateway_gets_no_put() {
    let relay = crate::federated_identity::testing::community(false).await;
    let served = relay.serve(vec![crate::federated_identity::testing::reply(
        "200 OK",
        r#"{"name":"No gateway"}"#,
    )]);
    let failure = put(&installed(true), relay.origin.as_str())
        .await
        .unwrap_err();
    assert_eq!(failure.message, "This community has no webhook gateway");
    let heads = served.heads().await;
    assert_eq!(heads.len(), 1);
    assert!(heads[0].starts_with("GET / "), "{}", heads[0]);
}
