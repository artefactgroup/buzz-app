//! Credential requests through the production path: real manager, vault on
//! fake keys, native admission and the protected client, into a loopback
//! HTTPS server that trusts nothing but its test root.
use super::credential::{self, Authorize};
use super::*;
use crate::host_secrets::tests::{fixture_for, Fixture, Hold, PLUGIN};
use crate::host_secrets::{HostSecrets, Mode};
use base64::{engine::general_purpose::STANDARD, Engine};
use buzzodz_plugins::secret_vault::Vault;
use buzzodz_plugins::{Manager, Retire};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

const VALUE: &str = "dummy-Credential/Value+%42~not-real";
const RAW: &str = "dummy-raw-key-0123456789";

/// One request as the server read it, waiting for the test to answer.
struct Received {
    head: String,
    body: Vec<u8>,
    reply: oneshot::Sender<Vec<u8>>,
}
/// A loopback HTTPS server; every connection is counted as it is accepted.
struct Server {
    origin: String,
    accepted: Arc<AtomicUsize>,
    requests: mpsc::UnboundedReceiver<Received>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}
async fn server() -> Server {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("https://{}", listener.local_addr().unwrap());
    let acceptor = crate::federated_identity::testing::acceptor();
    let accepted = Arc::new(AtomicUsize::new(0));
    let (sender, requests) = mpsc::unbounded_channel();
    let count = accepted.clone();
    let task = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            count.fetch_add(1, Ordering::SeqCst);
            let (acceptor, sender) = (acceptor.clone(), sender.clone());
            connections.spawn(async move {
                let Ok(mut stream) = acceptor.accept(tcp).await else {
                    return;
                };
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let Ok(byte) = stream.read_u8().await else {
                        return;
                    };
                    head.push(byte);
                }
                let head = String::from_utf8(head).unwrap();
                let length = head
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                let mut body = vec![0; length];
                if stream.read_exact(&mut body).await.is_err() {
                    return;
                }
                let (reply, answer) = oneshot::channel();
                let _ = sender.send(Received { head, body, reply });
                if let Ok(answer) = answer.await {
                    let _ = stream.write_all(&answer).await;
                    let _ = stream.shutdown().await;
                }
            });
        }
    });
    Server {
        origin,
        accepted,
        requests,
        task,
    }
}
impl Server {
    async fn next(&mut self) -> Received {
        tokio::time::timeout(Duration::from_secs(10), self.requests.recv())
            .await
            .expect("no request reached the server")
            .unwrap()
    }
    /// Nothing reached this server: no connection, no request.
    fn untouched(&mut self) -> bool {
        self.accepted.load(Ordering::SeqCst) == 0 && self.requests.try_recv().is_err()
    }
}

fn reply(status: &str, fields: &[&str], body: &str) -> Vec<u8> {
    let mut text = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n", body.len());
    for field in fields {
        text.push_str(field);
        text.push_str("\r\n");
    }
    text.push_str("Connection: close\r\n\r\n");
    text.push_str(body);
    text.into_bytes()
}
fn json(body: &str) -> Vec<u8> {
    reply("200 OK", &["Content-Type: application/json"], body)
}

/// The plugin's `api` slot covers GET and POST under `/v1/`; `raw` sends
/// its value bare in `x-api-key` to any path.
fn plugin(origin: &str) -> Fixture {
    let f = fixture_for(
        Mode::Packaged,
        Duration::from_secs(30),
        serde_json::json!({"networkOrigins": [origin], "secrets": [
            {"id": "api", "label": "API key", "origins": [origin], "header": "Authorization",
             "scheme": "Bearer", "methods": ["GET", "POST"], "pathPrefixes": ["/v1/"]},
            {"id": "raw", "label": "Raw key", "origins": [origin], "header": "x-api-key",
             "scheme": ""}]}),
    );
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, VALUE.as_bytes())
        .unwrap();
    f
}
fn save_raw(f: &Fixture) {
    let raw = f
        .manager
        .credential_target(PLUGIN, &f.revision, "raw", &f.viewer)
        .unwrap()
        .slot;
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &raw, RAW.as_bytes())
        .unwrap();
}
fn input(url: String, method: &str, slot: &str) -> HostRequest {
    HostRequest {
        url,
        method: method.into(),
        headers: BTreeMap::new(),
        body: (method == "POST").then(|| r#"{"n":1}"#.into()),
        timeout_ms: None,
        secret_slot: Some(slot.into()),
    }
}
/// The request as `plugin_host_request` hands it over, on its own task.
fn start(
    f: &Fixture,
    label: &str,
    request: HostRequest,
    once: Option<Authorize>,
) -> tokio::task::JoinHandle<Result<HostResponse, String>> {
    let (secrets, manager, identity, revision, label): (HostSecrets, _, _, _, String) = (
        f.secrets.clone(),
        f.manager.clone(),
        f.identity.clone(),
        f.revision.clone(),
        label.into(),
    );
    tokio::spawn(async move {
        credential::send(
            &secrets,
            manager,
            &identity,
            &label,
            PLUGIN.into(),
            revision,
            request,
            once,
        )
        .await
    })
}
async fn send(f: &Fixture, request: HostRequest) -> Result<HostResponse, String> {
    start(f, "main", request, None).await.unwrap()
}
fn once(calls: &Arc<HostCalls>, f: &Fixture, envelope: &Once) -> Authorize {
    let (calls, revision) = (calls.clone(), f.revision.clone());
    let envelope: Once = serde_json::from_value(serde_json::to_value(envelope).unwrap()).unwrap();
    Arc::new(move |claim| calls.authorize("main", "post", PLUGIN, &revision, &envelope, claim))
}
fn envelope(calls: &HostCalls) -> Once {
    let context = calls.context("main").unwrap();
    Once {
        boot: context.boot,
        page: context.page,
        activation: uuid::Uuid::new_v4().to_string(),
        call_id: uuid::Uuid::new_v4().to_string(),
    }
}
/// Another handle on the fixture's vault and keys, as another copy of the
/// app would have; it is not another process.
fn other_vault(f: &Fixture) -> Vault {
    let custodian = f.vault.custodian().clone();
    let custody = custodian.custody().unwrap();
    Vault::open(f.home.clone(), custodian, f.keys.clone(), custody)
}
fn field<'a>(head: &'a str, name: &str) -> Vec<&'a str> {
    head.lines()
        .filter_map(|line| line.split_once(':'))
        .filter(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_the_credential_natively_and_returns_its_echoes_replaced() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let mut get = input(format!("{}/v1/items?page=2", server.origin), "GET", "api");
    get.headers.insert("Accept-Encoding".into(), "gzip".into());
    let running = start(&f, "main", get, None);
    let request = server.next().await;
    assert!(request
        .head
        .starts_with("GET /v1/items?page=2 HTTP/1.1\r\n"));
    let authority = server.origin.trim_start_matches("https://");
    assert_eq!(
        field(&request.head, "authorization"),
        [format!("Bearer {VALUE}")]
    );
    assert_eq!(field(&request.head, "host"), [authority]);
    assert_eq!(field(&request.head, "accept-encoding"), ["identity"]);
    assert!(field(&request.head, "cookie").is_empty());
    let percent = VALUE.replace('/', "%2F").replace('+', "%2b");
    request
        .reply
        .send(reply(
            "200 OK",
            &[
                "Content-Type: application/json",
                "Set-Cookie: session=abc",
                &format!("X-Echo: Bearer {percent}"),
            ],
            &format!(r#"{{"seen":"{VALUE}","b64":"{}"}}"#, STANDARD.encode(VALUE)),
        ))
        .unwrap();
    let response = running.await.unwrap().unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.body, r#"{"seen":"[REDACTED]","b64":"[REDACTED]"}"#);
    assert_eq!(response.headers["x-echo"], "Bearer [REDACTED]");
    assert!(!response.headers.contains_key("set-cookie"));

    // A protected POST is the same request with a once envelope; protection
    // doesn't depend on it. The raw slot sends its value bare.
    let calls = Arc::new(HostCalls::default());
    let first = envelope(&calls);
    let url = format!("{}/submit", server.origin);
    let submit = || {
        start(
            &f,
            "main",
            input(url.clone(), "POST", "raw"),
            Some(once(&calls, &f, &first)),
        )
    };
    // A refusal before the first handoff leaves the call ID usable.
    assert!(submit()
        .await
        .unwrap()
        .unwrap_err()
        .ends_with("nothing was sent"));
    save_raw(&f);
    let running = submit();
    let request = server.next().await;
    assert!(request.head.starts_with("POST /submit HTTP/1.1\r\n"));
    assert_eq!(field(&request.head, "x-api-key"), [RAW]);
    assert!(field(&request.head, "authorization").is_empty());
    assert_eq!(request.body, br#"{"n":1}"#);
    request.reply.send(reply("201 Created", &[], "")).unwrap();
    assert_eq!(running.await.unwrap().unwrap().status, 201);
    // Its envelope is spent, and naming another slot doesn't make it new.
    assert_eq!(
        submit().await.unwrap().unwrap_err(),
        "Host call already consumed; outcome unknown"
    );
    let other = start(
        &f,
        "main",
        input(format!("{}/v1/submit", server.origin), "POST", "api"),
        Some(once(&calls, &f, &first)),
    );
    assert_eq!(
        other.await.unwrap().unwrap_err(),
        "Host call already consumed; outcome unknown"
    );
    // Losing the credential can't turn an issued POST into a safe retry.
    f.vault.clear(&f.viewer, &f.profile, PLUGIN, "raw").unwrap();
    assert_eq!(
        submit().await.unwrap().unwrap_err(),
        "Host call already consumed; outcome unknown"
    );
    assert_eq!(server.accepted.load(Ordering::SeqCst), 2);
    f.idle().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_before_anything_is_sent() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let origin = server.origin.clone();
    let at = |path: &str| format!("{origin}{path}");
    let with = |name: &str| {
        let mut request = input(at("/v1/items"), "GET", "api");
        request.headers.insert(name.into(), "plugin".into());
        request
    };
    let calls = Arc::new(HostCalls::default());
    let cases: Vec<(&str, HostRequest, Option<Authorize>)> = vec![
        (
            "undeclared slot",
            input(at("/v1/items"), "GET", "other"),
            None,
        ),
        ("unsaved slot", input(at("/v1/items"), "GET", "raw"), None),
        (
            "outside the directory",
            input(at("/v10/items"), "GET", "api"),
            None,
        ),
        ("the directory itself", input(at("/v1"), "GET", "api"), None),
        (
            "undeclared method",
            input(at("/v1/items"), "DELETE", "api"),
            None,
        ),
        (
            "escaped dots",
            input(at("/v1/%2e%2e/admin"), "GET", "api"),
            None,
        ),
        (
            "double escaped",
            input(at("/v1/%252e%252e/admin"), "GET", "api"),
            None,
        ),
        (
            "dot segment",
            input(at("/v1/../v1/items"), "GET", "api"),
            None,
        ),
        ("backslash", input(at("/v1\\items"), "GET", "api"), None),
        ("fragment", input(at("/v1/items#x"), "GET", "api"), None),
        (
            "plain HTTP",
            input(at("/v1/").replace("https", "http"), "GET", "api"),
            None,
        ),
        (
            "another port",
            input("https://127.0.0.1:1/v1/".into(), "GET", "api"),
            None,
        ),
        ("its own header", with("AUTHORIZATION"), None),
        ("a cookie", with("Cookie"), None),
        ("a host", with("Host"), None),
        (
            "once without POST",
            input(at("/v1/items"), "GET", "api"),
            Some(once(&calls, &f, &envelope(&calls))),
        ),
    ];
    for (case, request, once) in cases {
        assert!(
            start(&f, "main", request, once).await.unwrap().is_err(),
            "{case}"
        );
    }
    let entry = start(
        &f,
        "secret-entry-x",
        input(at("/v1/items"), "GET", "api"),
        None,
    );
    assert!(entry.await.unwrap().is_err());
    f.idle().await;
    assert!(server.untouched());
    // The same server takes a declared request.
    let running = start(&f, "main", input(at("/v1/items%20all"), "GET", "api"), None);
    server.next().await.reply.send(json("{}")).unwrap();
    assert_eq!(running.await.unwrap().unwrap().body, "{}");
}

#[tokio::test(flavor = "multi_thread")]
async fn never_follows_a_redirect_or_sends_twice() {
    let mut server = server().await;
    let mut elsewhere = self::server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    let running = start(&f, "main", input(url.clone(), "POST", "api"), None);
    let location = format!("Location: {}/v1/next?key={VALUE}", elsewhere.origin);
    server
        .next()
        .await
        .reply
        .send(reply("307 Temporary Redirect", &[&location], ""))
        .unwrap();
    let response = running.await.unwrap().unwrap();
    assert_eq!(response.status, 307);
    assert_eq!(
        response.headers["location"],
        format!("{}/v1/next?key=[REDACTED]", elsewhere.origin)
    );
    for answer in [
        reply("503 Service Unavailable", &["Retry-After: 0"], ""),
        reply("429 Too Many Requests", &[], ""),
    ] {
        let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
        server.next().await.reply.send(answer).unwrap();
        assert!(running.await.unwrap().unwrap().status >= 429);
    }
    // A connection that ends without an answer is a failure of unknown outcome.
    let running = start(&f, "main", input(url.clone(), "POST", "api"), None);
    drop(server.next().await);
    let error = running.await.unwrap().unwrap_err();
    assert!(error.ends_with("outcome unknown"), "{error}");
    // And a response that can't be checked whole isn't returned at all.
    let running = start(&f, "main", input(url, "GET", "api"), None);
    server
        .next()
        .await
        .reply
        .send(reply(
            "200 OK",
            &["Content-Type: application/json", "Content-Encoding: gzip"],
            VALUE,
        ))
        .unwrap();
    let error = running.await.unwrap().unwrap_err();
    assert!(
        error.contains("discarded") && !error.contains(VALUE),
        "{error}"
    );
    f.idle().await;
    assert_eq!(server.accepted.load(Ordering::SeqCst), 5);
    assert!(server.requests.try_recv().is_err());
    assert!(elsewhere.untouched());
}

#[tokio::test(flavor = "multi_thread")]
async fn retirement_before_the_handoff_sends_nothing() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    // Each retirement lands while the request's key read is held open.
    type Retirement = Box<dyn Fn(&Fixture)>;
    let retirements: Vec<(&str, Retirement)> = vec![
        ("main page reloaded", Box::new(|f| f.secrets.page_load())),
        (
            "main window closed",
            Box::new(|f| f.secrets.retire(Retire::All)),
        ),
        (
            "plugin disabled",
            // Turning it off forgets its credentials, so later cases save
            // them again.
            Box::new(|f| {
                f.manager.change("disable", PLUGIN).unwrap();
                f.manager.change("enable", PLUGIN).unwrap();
            }),
        ),
        (
            "registry replaced with the same bytes",
            Box::new(|f| {
                let registry = f.registry();
                let copy = registry.with_extension("copy");
                std::fs::copy(&registry, &copy).unwrap();
                std::fs::rename(&copy, &registry).unwrap();
            }),
        ),
    ];
    for (case, retire) in retirements {
        f.keys.hold(true);
        let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
        f.key_waits(1).await;
        tokio::task::block_in_place(|| retire(&f));
        f.keys.hold(false);
        let error = running.await.unwrap().unwrap_err();
        assert!(
            error.to_ascii_lowercase().ends_with("nothing was sent"),
            "{case}: {error}"
        );
        f.idle().await;
        f.vault
            .save(&f.viewer, &f.profile, PLUGIN, &f.slot, VALUE.as_bytes())
            .unwrap();
    }
    // Sign-out pauses new work and retires what's running.
    f.keys.hold(true);
    let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
    f.key_waits(1).await;
    let paused = f.secrets.pause().await;
    f.keys.hold(false);
    let error = running.await.unwrap().unwrap_err();
    assert!(error.ends_with("nothing was sent"), "{error}");
    f.idle().await;
    drop(paused);
    assert!(server.untouched());
    let running = start(&f, "main", input(url, "GET", "api"), None);
    server.next().await.reply.send(json("{}")).unwrap();
    assert!(running.await.unwrap().is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn retirement_after_the_handoff_stops_receiving() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    let clear = || {
        f.secrets.clear(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
        )
    };
    let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
    // The server has the request: it was sent and can't be recalled. It
    // holds its answer throughout.
    let held = server.next().await;
    assert_eq!((f.running(), f.requests()), (0, 1));
    // Clear retires the request, which stops receiving, and goes through.
    clear().await.unwrap();
    let error = running.await.unwrap().unwrap_err();
    assert!(
        error.contains("discarded") && error.ends_with("outcome unknown"),
        "{error}"
    );
    assert_eq!(f.requests(), 0);
    assert!(f.saved().is_none());
    drop(held);

    // Sign-out's pause does the same, so its wait ends with nothing running.
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, VALUE.as_bytes())
        .unwrap();
    let running = start(&f, "main", input(url, "GET", "api"), None);
    let held = server.next().await;
    let paused = f.secrets.pause().await;
    assert_eq!((f.running(), f.requests()), (0, 0));
    assert!(running
        .await
        .unwrap()
        .unwrap_err()
        .ends_with("outcome unknown"));
    drop((paused, held));
}

#[tokio::test(flavor = "multi_thread")]
async fn clear_and_reset_discard_requests_sent_while_draining() {
    let mut server = server().await;
    // Clear of the saved slot, Clear of the empty `raw` slot, then Reset.
    for slot in [Some("api"), Some("raw"), None] {
        let f = plugin(&server.origin);
        // Hold the first request until the second has reached the server.
        let (first, _waiter) = f.secrets.admit_request(&f.identity, PLUGIN).unwrap();
        let revoke = async {
            match slot {
                Some(slot) => {
                    f.secrets
                        .clear(
                            f.manager.clone(),
                            &f.identity,
                            PLUGIN.into(),
                            f.revision.clone(),
                            slot.into(),
                        )
                        .await
                }
                None => f.secrets.reset(&f.identity, &f.viewer).await,
            }
        };
        tokio::pin!(revoke);
        tokio::select! {
            () = first.retired() => {}
            result = &mut revoke => panic!("didn't wait for the first request: {result:?}"),
        }
        let calls = Arc::new(HostCalls::default());
        let second = start(
            &f,
            "main",
            input(format!("{}/v1/items", server.origin), "POST", "api"),
            Some(once(&calls, &f, &envelope(&calls))),
        );
        let sent = server.next().await;
        drop(first);
        revoke.await.unwrap();
        let _ = sent.reply.send(json("{}"));
        // Sent after Clear or Reset began, answered after it finished.
        let error = second.await.unwrap().unwrap_err();
        assert!(
            error.contains("discarded") && error.ends_with("outcome unknown"),
            "{slot:?}: {error}"
        );
    }
    // A request that starts while Reset is deleting waits for it, then
    // finds nothing saved.
    let f = plugin(&server.origin);
    f.keys.hold(true);
    let reset = {
        let (secrets, identity, viewer) = (f.secrets.clone(), f.identity.clone(), f.viewer.clone());
        tokio::spawn(async move { secrets.reset(&identity, &viewer).await })
    };
    f.key_waits(1).await;
    let late = start(
        &f,
        "main",
        input(format!("{}/v1/items", server.origin), "POST", "api"),
        None,
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(f.keys.waiting(), 1);
    f.keys.hold(false);
    reset.await.unwrap().unwrap();
    assert!(late.await.unwrap().is_err() && f.saved().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clear_from_a_reloaded_page_leaves_the_new_pages_requests_alone() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let (first, _waiter) = f.secrets.admit_request(&f.identity, PLUGIN).unwrap();
    // The empty `raw` slot: this Clear has nothing to remove.
    let clear = f.secrets.clear(
        f.manager.clone(),
        &f.identity,
        PLUGIN.into(),
        f.revision.clone(),
        "raw".into(),
    );
    tokio::pin!(clear);
    tokio::select! {
        () = first.retired() => {}
        result = &mut clear => panic!("didn't wait for the first request: {result:?}"),
    }
    f.secrets.page_load();
    let url = format!("{}/v1/items", server.origin);
    let newer = start(&f, "main", input(url, "GET", "api"), None);
    let sent = server.next().await;
    drop(first);
    assert_eq!(clear.await.unwrap_err(), "Buzz reloaded; try again");
    sent.reply.send(json("{}")).unwrap();
    assert_eq!(newer.await.unwrap().unwrap().status, 200);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_handed_off_lets_its_credential_change_and_answers_with_what_it_sent() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    let other = other_vault(&f);
    let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
    let request = server.next().await;
    assert_eq!(
        field(&request.head, "authorization"),
        [format!("Bearer {VALUE}")]
    );
    // While it waits on the network, its credential can be replaced.
    tokio::task::block_in_place(|| {
        other
            .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"replaced-value")
            .unwrap()
    });
    assert_eq!(f.saved().as_deref(), Some(&b"replaced-value"[..]));
    let echo = format!(r#"{{"echo":"{VALUE}"}}"#);
    request.reply.send(json(&echo)).unwrap();
    let response = running.await.unwrap().unwrap();
    assert_eq!(response.body, r#"{"echo":"[REDACTED]"}"#);
    assert_eq!(server.accepted.load(Ordering::SeqCst), 1);

    // Any rewrite of the plugin registry meanwhile, even to the same bytes,
    // discards the answer.
    let running = start(&f, "main", input(url, "GET", "api"), None);
    let request = server.next().await;
    let registry = f.registry();
    let copy = registry.with_extension("copy");
    std::fs::copy(&registry, &copy).unwrap();
    std::fs::rename(&copy, &registry).unwrap();
    request.reply.send(json("{}")).unwrap();
    let error = running.await.unwrap().unwrap_err();
    assert!(
        error.contains("changed") && error.ends_with("outcome unknown"),
        "{error}"
    );
    f.idle().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_is_chosen_only_while_the_vault_still_admits_work() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    // Another copy's management commits only once the answer is chosen.
    let other = Manager::open(Some(f.plugins.clone()), "test", false).unwrap();
    let gate = Hold::answer_chosen(&f);
    let running = start(&f, "main", input(url.clone(), "GET", "api"), None);
    let request = server.next().await;
    request.reply.send(json("{}")).unwrap();
    gate.reached().await;
    let disabling = std::thread::spawn(move || other.change("disable", PLUGIN).map(drop));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!disabling.is_finished());
    gate.release();
    assert!(running.await.unwrap().is_ok());
    disabling.join().unwrap().unwrap();
    f.manager.change("enable", PLUGIN).unwrap();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, VALUE.as_bytes())
        .unwrap();
    // A sign-out finished elsewhere after the handoff: the answer is
    // discarded, never retried.
    let running = start(&f, "main", input(url, "GET", "api"), None);
    let request = server.next().await;
    tokio::task::block_in_place(|| f.vault.custodian().advance_custody()).unwrap();
    request.reply.send(json("{}")).unwrap();
    let error = running.await.unwrap().unwrap_err();
    assert!(
        error.contains("custody") && error.ends_with("outcome unknown"),
        "{error}"
    );
    assert_eq!(server.accepted.load(Ordering::SeqCst), 2);
    f.idle().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_caller_that_stops_waiting_leaves_the_work_owned_until_it_ends() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    // Past its deadline during the key read: answered, never sent later.
    f.keys.hold(true);
    let mut quick = input(url.clone(), "GET", "api");
    quick.timeout_ms = Some(50);
    assert_eq!(
        send(&f, quick).await.unwrap_err(),
        "Host request timed out; nothing was sent"
    );
    assert_eq!((f.running(), f.requests()), (1, 1));
    // A caller dropped during the key read.
    let dropped = start(&f, "main", input(url.clone(), "GET", "api"), None);
    f.key_waits(2).await;
    dropped.abort();
    assert!(dropped.await.unwrap_err().is_cancelled());
    assert_eq!((f.running(), f.requests()), (2, 2));
    f.keys.hold(false);
    f.idle().await;
    assert!(server.untouched());
    // Past its deadline after the handoff: the outcome is unknown.
    let mut slow = input(url, "GET", "api");
    slow.timeout_ms = Some(300);
    let running = start(&f, "main", slow, None);
    let request = server.next().await;
    let error = running.await.unwrap().unwrap_err();
    assert!(error.ends_with("outcome unknown"), "{error}");
    f.idle().await;
    drop(request);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_timeout_during_the_handoff_reports_an_unknown_outcome() {
    let server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    // The once envelope is spent inside the handoff gate; hold it there.
    let (reached, at_gate) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let released = Mutex::new(released);
    let gated: Authorize = Arc::new(move |claim| {
        assert!(matches!(claim, Claim::Consume(_)));
        reached.send(()).unwrap();
        released.lock().unwrap().recv().unwrap();
        Ok(())
    });
    let mut request = input(url, "POST", "api");
    request.timeout_ms = Some(500);
    let started = tokio::time::Instant::now();
    let running = start(&f, "main", request, Some(gated));
    tokio::task::spawn_blocking(move || at_gate.recv().unwrap())
        .await
        .unwrap();
    // Let the caller's deadline pass while the handoff still holds the gate.
    // The release comes from its own thread: a caller settling its answer
    // waits on that gate, so the release can't depend on the runtime.
    let after = (started + Duration::from_millis(700)).into_std();
    std::thread::spawn(move || {
        std::thread::sleep(after.saturating_duration_since(std::time::Instant::now()));
        release.send(()).unwrap();
    });
    let error = running.await.unwrap().unwrap_err();
    assert!(error.ends_with("outcome unknown"), "{error}");
    f.idle().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn four_running_requests_make_a_fifth_busy() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    f.keys.hold(true);
    let running: Vec<_> = (0..4)
        .map(|_| start(&f, "main", input(url.clone(), "GET", "api"), None))
        .collect();
    f.key_waits(4).await;
    assert!(send(&f, input(url.clone(), "GET", "api"))
        .await
        .unwrap_err()
        .contains("in use"));
    f.keys.hold(false);
    for _ in 0..4 {
        server.next().await.reply.send(json("{}")).unwrap();
    }
    for request in running {
        assert!(request.await.unwrap().is_ok());
    }
    f.idle().await;
    let again = start(&f, "main", input(url, "GET", "api"), None);
    server.next().await.reply.send(json("{}")).unwrap();
    assert!(again.await.unwrap().is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_waiting_on_the_network_hold_no_worker() {
    let mut server = server().await;
    let f = plugin(&server.origin);
    let url = format!("{}/v1/items", server.origin);
    let running: Vec<_> = (0..4)
        .map(|_| start(&f, "main", input(url.clone(), "GET", "api"), None))
        .collect();
    let mut held = Vec::new();
    for _ in 0..4 {
        held.push(server.next().await);
    }
    assert_eq!((f.running(), f.requests()), (0, 4));
    // Settings still gets its answer; a fifth request is refused at once.
    assert_eq!(
        f.status().await,
        Ok(buzzodz_plugins::secret_vault::SlotState::Saved)
    );
    assert!(send(&f, input(url.clone(), "GET", "api"))
        .await
        .unwrap_err()
        .contains("in use"));
    for request in held {
        request.reply.send(json("{}")).unwrap();
    }
    for request in running {
        assert!(request.await.unwrap().is_ok());
    }
    f.idle().await;

    // A response is checked on the request's own step, so key-store work
    // holding every worker can't cost a request that already ran its answer.
    let running = start(&f, "main", input(url, "GET", "api"), None);
    let request = server.next().await;
    f.keys.hold(true);
    let stuck: Vec<_> = (0..4).map(|_| f.status_task()).collect();
    f.key_waits(4).await;
    assert_eq!(f.running(), 4);
    let echo = format!(r#"{{"echo":"{VALUE}"}}"#);
    request.reply.send(json(&echo)).unwrap();
    let response = running.await.unwrap().unwrap();
    assert_eq!(response.body, r#"{"echo":"[REDACTED]"}"#);
    assert_eq!(f.requests(), 0);
    f.keys.hold(false);
    for status in stuck {
        assert!(status.await.unwrap().is_ok());
    }
    f.idle().await;
}
