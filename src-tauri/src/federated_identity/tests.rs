use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
pub(super) struct Memory {
    pub(super) raw: Mutex<Option<Zeroizing<Vec<u8>>>>,
    pub(super) compare_gate: Mutex<Option<super::agent::grant::tests::Gate>>,
    /// Holds the next read after it reads the item. `load` reads too.
    pub(super) read_gate: Mutex<Option<super::agent::grant::tests::Gate>>,
    pub(super) refusal: Mutex<Option<String>>,
    pub(super) denied: AtomicBool,
    /// `remove` marks the refusal, then finds secure storage busy.
    pub(super) busy: AtomicBool,
    /// `load` finds secure storage busy.
    pub(super) load_busy: AtomicBool,
    /// Holds the next load before it checks `load_busy`.
    pub(super) load_gate: Mutex<Option<super::agent::grant::tests::Gate>>,
    /// Holds the next remove before it starts.
    pub(super) remove_gate: Mutex<Option<super::agent::grant::tests::Gate>>,
    /// `remove` finds the item's lock held before it compares the item, as
    /// `SecureStore` reports `storage-busy` once it has marked the refusal.
    pub(super) contended: AtomicBool,
    reads: AtomicUsize,
    /// `Store::release_holds`, for every revision.
    borrowed: AtomicBool,
}
impl Store for Memory {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        let raw = self.raw.lock().unwrap().clone();
        if let Some((held, release)) = self.read_gate.lock().unwrap().take() {
            held.send(()).unwrap();
            release.recv().unwrap();
        }
        Ok(raw)
    }
    fn compare(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str> {
        let mut raw = self.raw.lock().unwrap();
        if raw.as_ref().map(|v| v.as_slice()) != expected {
            return Err("session-changed");
        }
        if self.denied.load(Ordering::SeqCst) {
            return Err("storage-denied");
        }
        *raw = replacement.map(|value| Zeroizing::new(value.to_vec()));
        drop(raw);
        if let Some((held, release)) = self.compare_gate.lock().unwrap().take() {
            held.send(()).unwrap();
            release.recv().unwrap();
        }
        Ok(())
    }
    fn load(&self) -> Result<store::LoadedRecord, &'static str> {
        if let Some((held, release)) = self.load_gate.lock().unwrap().take() {
            held.send(()).unwrap();
            release.recv().unwrap();
        }
        if self.load_busy.load(Ordering::SeqCst) {
            return Err("storage-busy");
        }
        Ok((self.read()?, self.refusal.lock().unwrap().clone()))
    }
    fn remove(&self, expected: &[u8], revision: &str) -> Result<(), &'static str> {
        // Taken first: a remove held here mustn't lock out the next one.
        let gate = self.remove_gate.lock().unwrap().take();
        if let Some((held, release)) = gate {
            held.send(()).unwrap();
            release.recv().unwrap();
        }
        if self.contended.load(Ordering::SeqCst) {
            return Err("storage-busy");
        }
        let mut raw = self.raw.lock().unwrap();
        if raw.as_ref().map(|value| value.as_slice()) != Some(expected) {
            return Err("session-changed");
        }
        *self.refusal.lock().unwrap() = Some(revision.into());
        if self.denied.load(Ordering::SeqCst) {
            return Err("storage-denied");
        }
        if self.busy.load(Ordering::SeqCst) {
            return Err("storage-busy");
        }
        *raw = None;
        *self.refusal.lock().unwrap() = None;
        Ok(())
    }
    fn release_holds(&self, _: &str) -> bool {
        self.borrowed.load(Ordering::SeqCst)
    }
}
pub(super) fn host(store: Arc<Memory>) -> FederatedIdentity {
    let config = Config::parse(r#"{"version":1,"id":"test","identityOrigin":"https://identity.example","adapterBase":"https://identity.example","apiBasePath":"/api/","communityHosts":["relay.example"]}"#).unwrap();
    FederatedIdentity::with_store(Some(config), "fingerprint".into(), "account".into(), store)
}
pub(super) fn record() -> Arc<Session> {
    let record = Record {
        version: 1,
        device_key: None,
        dpop_mode: None,
        fingerprint: "fingerprint".into(),
        revision: uuid::Uuid::new_v4().to_string(),
        session_token: "fixture-session-token".into(),
        expires_at: "2099-01-01T00:00:00Z".into(),
        email: None,
    };
    let raw = Zeroizing::new(serde_json::to_vec(&record).unwrap());
    Arc::new(Session {
        key: None,
        record,
        raw,
        issued_at: 0,
    })
}

#[test]
fn each_community_routes_by_host_to_its_own_server() {
    let servers = config::compiled(
        Some(r#"{"version":1,"id":"bb-acme","identityOrigin":"https://acme.builderlab.xyz","communityHosts":["buzz.acme.builderlab.xyz"],"adapterBase":"https://acme.builderlab.xyz/api/goose","apiBasePath":"/api/goose/"}"#),
        None,
        None,
    )
    .unwrap();
    let server = |config: Config| {
        FederatedIdentity::with_store(
            Some(config),
            String::new(),
            String::new(),
            Arc::new(Memory::default()),
        )
    };
    let mut servers = servers.into_iter();
    let first = servers.next().unwrap();
    let public = server(servers.next().unwrap());
    let first = FederatedIdentity::build(
        Some(first),
        String::new(),
        String::new(),
        Arc::new(Memory::default()),
        vec![public.clone()],
        None,
        None,
    );
    let id = |relay: &str| {
        first
            .server_for(relay)
            .unwrap()
            .0
            .config
            .as_ref()
            .unwrap()
            .id
            .clone()
    };
    assert_eq!(id("wss://buzz.acme.builderlab.xyz"), "bb-acme");
    assert_eq!(id("wss://team.communities.buzz.xyz"), "bb-public");
    assert!(first
        .server_for("wss://team.communities.buzz.xyz")
        .unwrap()
        .is(&public));
    // A community no server covers stays with the first, which attaches no token.
    assert_eq!(id("wss://relay.example"), "bb-acme");
    assert_eq!(
        first
            .server_for_command(Some("https://Team.communities.buzz.xyz"), None)
            .unwrap()
            .0
            .config
            .as_ref()
            .unwrap()
            .id,
        "bb-public"
    );
    assert!(first.server_for_command(None, None).unwrap().is(&first));
    // Settings names a server by id: each signs out on its own.
    assert!(first
        .server_for_command(None, Some("bb-public"))
        .unwrap()
        .is(&public));
    assert!(first
        .server_for_command(None, Some("bb-acme"))
        .unwrap()
        .is(&first));
    assert!(first.server_for_command(None, Some("other")).is_err());
    assert_eq!(
        first
            .servers()
            .iter()
            .map(|server| server.0.config.as_ref().unwrap().id.as_str())
            .collect::<Vec<_>>(),
        ["bb-acme", "bb-public"]
    );
}

/// The build's first server, with `peers`, adding Builderlab customers'
/// servers when `customers`, without listing them.
pub(super) fn with_customers(
    first: Config,
    peers: Vec<FederatedIdentity>,
    customers: bool,
) -> FederatedIdentity {
    customers_listed_in(first, peers, customers.then_some(None))
}
/// The build's first server, adding Builderlab customers' servers when
/// `customers`, listed in its file if it has one.
pub(super) fn customers_listed_in(
    first: Config,
    peers: Vec<FederatedIdentity>,
    customers: Option<Option<std::path::PathBuf>>,
) -> FederatedIdentity {
    FederatedIdentity::build(
        Some(first),
        String::new(),
        String::new(),
        Arc::new(Memory::default()),
        peers,
        customers.map(|record| Customers {
            profile: "default".into(),
            record,
        }),
        None,
    )
}

#[test]
fn a_builderlab_customer_gets_its_own_server_unless_a_compiled_one_covers_it() {
    let mut servers = config::compiled(
        Some(r#"[{"version":1,"id":"bb-acme","identityOrigin":"https://acme.builderlab.xyz","communityHosts":["buzz.acme.builderlab.xyz"],"adapterBase":"https://acme.builderlab.xyz/api/goose","apiBasePath":"/api/goose/"},{"version":1,"id":"bb-taken","identityOrigin":"https://identity.example","communityHosts":["taken.example"],"adapterBase":"https://identity.example","apiBasePath":"/api/"}]"#),
        None,
        None,
    )
    .unwrap()
    .into_iter();
    let first = servers.next().unwrap();
    let peers: Vec<_> = servers
        .map(|config| {
            FederatedIdentity::with_store(
                Some(config),
                String::new(),
                String::new(),
                Arc::new(Memory::default()),
            )
        })
        .collect();
    let first = with_customers(first, peers, true);
    let prepared = Arc::new(Mutex::new(Vec::new()));
    first.on_peer(Arc::new({
        let prepared = prepared.clone();
        move |server: &FederatedIdentity| {
            prepared
                .lock()
                .unwrap()
                .push(server.config().unwrap().id.clone())
        }
    }));
    let id = |relay: &str| {
        first
            .server_for(relay)
            .unwrap()
            .config()
            .unwrap()
            .id
            .clone()
    };
    // A compiled server wins for its own host.
    assert_eq!(id("wss://buzz.acme.builderlab.xyz"), "bb-acme");
    assert_eq!(id("wss://buzz.other.builderlab.xyz"), "bb-other");
    let other = first.server_for("wss://buzz.other.builderlab.xyz").unwrap();
    assert!(first
        .server_for("https://BUZZ.other.builderlab.xyz:443")
        .unwrap()
        .is(&other));
    assert_eq!(
        other.config().unwrap().endpoint("/v1/session").as_str(),
        "https://other.builderlab.xyz/api/goose/v1/session"
    );
    assert!(first
        .server_for_command(None, Some("bb-other"))
        .unwrap()
        .is(&other));
    // A compiled server's id is never taken over, and other hosts stay unrouted.
    for relay in [
        "wss://buzz.taken.builderlab.xyz",
        "wss://buzz.a.b.builderlab.xyz",
        "wss://buzz.other.builderlab.xyz:8443",
        "wss://app.other.builderlab.xyz",
    ] {
        assert_eq!(id(relay), "bb-acme", "{relay}");
    }
    assert_eq!(
        first
            .servers()
            .iter()
            .map(|server| server.config().unwrap().id.as_str())
            .collect::<Vec<_>>(),
        ["bb-acme", "bb-taken", "bb-public", "bb-other"]
    );
    // Each added server is prepared once, before it is used.
    assert_eq!(*prepared.lock().unwrap(), ["bb-other"]);
    let late = Arc::new(AtomicUsize::new(0));
    first.on_peer(Arc::new({
        let late = late.clone();
        move |_: &FederatedIdentity| {
            late.fetch_add(1, Ordering::SeqCst);
        }
    }));
    assert_eq!(late.load(Ordering::SeqCst), 1);
    // Its saved session is found again after a restart: the same account.
    let restarted = with_customers(
        config::Config::parse(config::BUILT_IN).unwrap(),
        Vec::new(),
        true,
    );
    let account = |server: &FederatedIdentity, relay: &str| {
        server.server_for(relay).unwrap().0.account.clone()
    };
    assert_eq!(
        account(&restarted, "wss://buzz.other.builderlab.xyz"),
        other.0.account
    );
    assert_ne!(
        account(&restarted, "wss://buzz.third.builderlab.xyz"),
        other.0.account
    );
    // Closing closes them, and adds no more.
    first.close();
    assert!(other.closed());
    assert!(first
        .server_for("wss://buzz.fourth.builderlab.xyz")
        .unwrap()
        .is(&first));
    // Without the built-in server there are no customers' servers.
    let without = with_customers(
        config::Config::parse(config::BUILT_IN).unwrap(),
        Vec::new(),
        false,
    );
    assert!(without
        .server_for("wss://buzz.other.builderlab.xyz")
        .unwrap()
        .is(&without));
}

#[test]
fn a_builderlab_customer_server_is_added_again_at_every_launch() {
    let root = tempfile::tempdir().unwrap();
    let record = root.path().join("first.customers");
    let launch = || {
        customers_listed_in(
            config::Config::parse(config::BUILT_IN).unwrap(),
            Vec::new(),
            Some(Some(record.clone())),
        )
    };
    let ids = |first: &FederatedIdentity| {
        first
            .servers()
            .iter()
            .map(|server| server.config().unwrap().id.clone())
            .collect::<Vec<_>>()
    };
    let first = launch();
    let kept = first.server_for("wss://buzz.kept.builderlab.xyz").unwrap();
    first.server_for("wss://buzz.kept.builderlab.xyz").unwrap();
    assert_eq!(
        std::fs::read_to_string(&record).unwrap(),
        "buzz.kept.builderlab.xyz\n"
    );
    // A later launch adds it before any of its communities is routed, under
    // the same account, without listing it twice.
    let next = launch();
    assert_eq!(ids(&next), ["bb-public", "bb-kept"]);
    let again = next.server_for("wss://buzz.kept.builderlab.xyz").unwrap();
    assert_eq!(again.0.account, kept.0.account);
    assert_eq!(
        std::fs::read_to_string(&record).unwrap(),
        "buzz.kept.builderlab.xyz\n"
    );
    // The list names hosts, never servers: other lines add nothing.
    std::fs::write(
        &record,
        "buzz.kept.builderlab.xyz\nidentity.example\nbuzz.a.b.builderlab.xyz\n\n",
    )
    .unwrap();
    assert_eq!(ids(&launch()), ["bb-public", "bb-kept"]);
    // A server that could not be listed is not used.
    let unlisted = customers_listed_in(
        config::Config::parse(config::BUILT_IN).unwrap(),
        Vec::new(),
        Some(Some(root.path().join("missing").join("\0"))),
    );
    assert!(unlisted
        .server_for("wss://buzz.other.builderlab.xyz")
        .is_err());
    assert_eq!(ids(&unlisted), ["bb-public"]);
    // A full Buzz sign-out deletes the list.
    store::remove_all(root.path().into()).unwrap();
    assert!(!record.exists());
    assert_eq!(ids(&launch()), ["bb-public"]);
}

#[tokio::test]
async fn signing_out_of_one_server_keeps_the_others_session() {
    let mut configs = config::compiled(
        Some(r#"{"version":1,"id":"bb-acme","identityOrigin":"https://acme.builderlab.xyz","communityHosts":["buzz.acme.builderlab.xyz"],"adapterBase":"https://acme.builderlab.xyz/api/goose","apiBasePath":"/api/goose/"}"#),
        None,
        None,
    )
    .unwrap()
    .into_iter();
    let signed_in = |mut config: Config, peers| {
        // Sign-out revokes here, never at Builderlab.
        config.identity_origin = UNREACHABLE.into();
        let store = Arc::new(Memory::default());
        let session = record();
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        let server = FederatedIdentity::build(
            Some(config),
            "fingerprint".into(),
            "account".into(),
            store.clone(),
            peers,
            None,
            None,
        );
        {
            let mut state = server.state();
            state.restored = true;
            state.session = Some(session);
            state.snapshot.status = Status::SignedIn;
        }
        (server, store)
    };
    let block = configs.next().unwrap();
    let (public, public_store) = signed_in(configs.next().unwrap(), Vec::new());
    let (first, first_store) = signed_in(block, vec![public.clone()]);
    let snapshot = first
        .server_for_command(None, Some("bb-public"))
        .unwrap()
        .sign_out(None)
        .await;
    assert!(snapshot.status == Status::SignedOut);
    assert!(public_store.raw.lock().unwrap().is_none());
    assert!(first.snapshot().status == Status::SignedIn);
    assert!(first_store.raw.lock().unwrap().is_some());
    // Only that server's session is revoked. Its logout fails, which
    // changes nothing.
    assert_eq!(super::agent::tests::bounded(revoked(&public)).await, 1);
    assert_eq!(revoked(&first).await, 0);
    let snapshot = public.snapshot();
    assert!(snapshot.status == Status::SignedOut);
    assert_eq!(snapshot.failure, None);
}

#[tokio::test]
async fn restored_snapshots_do_not_wait_for_an_interactive_operation() {
    use futures_util::FutureExt;
    let owner = host(Arc::new(Memory::default()));
    {
        let mut state = owner.state();
        state.restored = true;
        state.snapshot.status = Status::SigningIn;
    }
    let operation = owner.0.operation.lock().await;
    let snapshot = owner
        .restore()
        .now_or_never()
        .expect("a restored snapshot must not wait for the browser operation");
    assert!(snapshot.status == Status::SigningIn);
    drop(operation);
}

#[test]
fn a_callback_timeout_keeps_its_own_failure_code() {
    assert_eq!(callback_failure("Sign-in canceled."), "sign-in-canceled");
    assert_eq!(
        callback_failure(crate::oauth_callback::TIMED_OUT),
        "sign-in-timed-out"
    );
    assert_eq!(
        callback_failure("Sign-in listener failed"),
        "callback-refused"
    );
}

#[test]
fn the_login_start_asks_only_for_the_sign_up_screen_and_forced_login_it_was_given() {
    let config = host(Arc::new(Memory::default())).0.config.clone().unwrap();
    let start = "https://identity.example/v1/login/start?handoff_challenge=challenge&handoff_challenge_method=S256";
    for (signup, force_login, hints) in [
        (false, false, ""),
        (true, false, "&screen_hint=signup"),
        (false, true, "&prompt=login"),
        (true, true, "&screen_hint=signup&prompt=login"),
    ] {
        let asked = LoginStart {
            signup,
            force_login,
            ..LoginStart::default()
        };
        assert_eq!(
            login_start(&config, "challenge", &asked).as_str(),
            format!("{start}{hints}")
        );
    }
}

#[tokio::test]
async fn identity_action_login_refuses_dpop_malformed_and_inflight_attempts_before_opening_a_browser(
) {
    let app = tauri::test::mock_builder()
        .build(crate::app_context())
        .unwrap();
    for (mode, expected) in [
        ("dpop", "identity-action-unavailable"),
        ("malformed", "identity-action-unavailable"),
        ("signing-in", "sign-in-in-progress"),
        ("renewing", "sign-in-in-progress"),
    ] {
        let mut owner = host(Arc::new(Memory::default()));
        if mode == "dpop" {
            Arc::get_mut(&mut owner.0)
                .unwrap()
                .config
                .as_mut()
                .unwrap()
                .dpop = Some(config::DpopMode::Software);
        }
        if mode == "signing-in" {
            owner.state().snapshot.status = Status::SigningIn;
        }
        if mode == "renewing" {
            owner.state().snapshot.renewing = true;
        }
        let start = LoginStart {
            identity_action: Some(
                if mode == "malformed" {
                    "not-an-action"
                } else {
                    "00000000-0000-4000-8000-000000000001"
                }
                .into(),
            ),
            ..LoginStart::default()
        };
        assert_eq!(
            owner.sign_in(app.handle(), start).await.err(),
            Some(expected)
        );
    }
}

#[test]
fn identity_action_login_uses_the_account_cli_pkce_endpoint_not_the_adapter() {
    let mut config = host(Arc::new(Memory::default())).0.config.clone().unwrap();
    config.identity_origin = "https://account.example".into();
    config.api_base_path = "/mount/".into();
    let action = "00000000-0000-4000-8000-000000000001";
    let login = login_start(
        &config,
        "challenge",
        &LoginStart {
            identity_action: Some(action.into()),
            force_login: true,
            ..LoginStart::default()
        },
    );
    assert_eq!(
        login.origin().ascii_serialization(),
        "https://account.example"
    );
    assert_eq!(login.path(), "/mount/v1/auth/login");
    let query: std::collections::HashMap<_, _> = login.query_pairs().collect();
    assert_eq!(
        query.get("nostr_identity_action_id").map(|v| v.as_ref()),
        Some(action)
    );
    assert_eq!(query.get("type").map(|v| v.as_ref()), Some("cli"));
    assert_eq!(
        query.get("code_challenge").map(|v| v.as_ref()),
        Some("challenge")
    );
    assert_eq!(
        query.get("code_challenge_method").map(|v| v.as_ref()),
        Some("S256")
    );
    assert!(!query.contains_key("handoff_challenge"));
}

#[tokio::test]
async fn identity_action_exchange_uses_pkce_and_adopts_a_verified_cli_session() {
    for expiry in ["2099-01-01T00:00:00Z", "2099-01-01T00:00:00.123456Z"] {
        let (base, wire) = adapter(vec![
            serde_json::json!({"session_credential":"purpose-token","expires_at":expiry}),
            serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
        ])
        .await;
        let store = Arc::new(Memory::default());
        let mut owner = at_adapter(store.clone(), base.clone());
        let config = Arc::get_mut(&mut owner.0).unwrap().config.as_mut().unwrap();
        config.identity_origin = url::Url::parse(&base)
            .unwrap()
            .origin()
            .ascii_serialization();
        config.api_base_path = "/mount/".into();
        let revision = owner.snapshot().revision;
        owner
            .finish_login_flow(
                "code",
                "secret",
                &revision,
                &CancellationToken::new(),
                None,
                true,
            )
            .await
            .unwrap();
        let seen = wire.await.unwrap();
        assert_eq!(
            seen[0].target,
            "POST /mount/v1/auth/login/exchange HTTP/1.1"
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&seen[0].body).unwrap(),
            serde_json::json!({"code":"code","code_verifier":"secret"})
        );
        assert!(owner.snapshot().status == Status::SignedIn);
        assert_ne!(owner.snapshot().revision, revision);
        let saved = store.raw.lock().unwrap();
        let record: Record = serde_json::from_slice(saved.as_ref().unwrap()).unwrap();
        assert_eq!(record.expires_at, "2099-01-01T00:00:00Z");
    }
}

/// A server at the adapter `base` that keeps its sign-out mark at `marker`,
/// as a launch opens it (`FederatedIdentity::open`). Sign-out revokes at
/// `UNREACHABLE`, never at Builderlab.
fn marked(store: Arc<Memory>, base: String, marker: &std::path::Path) -> FederatedIdentity {
    let mut config = host(Arc::new(Memory::default())).0.config.clone().unwrap();
    config.adapter_base = base;
    config.identity_origin = UNREACHABLE.into();
    FederatedIdentity::build(
        Some(config),
        "fingerprint".into(),
        "account".into(),
        store,
        Vec::new(),
        None,
        Some(marker.into()),
    )
}
/// Whether this server's next sign-in asks for credentials when its caller
/// doesn't.
fn asks_for_credentials(server: &FederatedIdentity) -> bool {
    server.state().asking(LoginStart::default()).force_login
}

#[tokio::test]
async fn an_explicit_sign_out_asks_for_credentials_until_a_sign_in_completes_even_after_a_restart()
{
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let (base, server) = adapter(vec![
        serde_json::json!({"session_token":"fixture-session-token","expires_at":"2099-01-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"b@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let owner = marked(store.clone(), base.clone(), &marker);
    assert!(!asks_for_credentials(&owner));
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    {
        let mut state = owner.state();
        state.restored = true;
        owner.install_session(&mut state, session);
    }
    assert!(owner.sign_out(None).await.status == Status::SignedOut);
    assert!(asks_for_credentials(&owner));
    assert!(marker.exists());
    // The caller's own hints stay.
    let asked = owner.state().asking(LoginStart {
        signup: true,
        force_login: false,
        ..LoginStart::default()
    });
    assert!(asked.signup && asked.force_login);

    // Sign out, quit, launch: still asks.
    let restarted = marked(store.clone(), base.clone(), &marker);
    assert!(asks_for_credentials(&restarted));
    let revision = restarted.snapshot().revision;
    restarted
        .finish_login("code", "secret", &revision, &CancellationToken::new())
        .await
        .unwrap();
    assert!(restarted.snapshot().status == Status::SignedIn);
    assert!(!asks_for_credentials(&restarted));
    assert!(!marker.exists());
    assert!(!asks_for_credentials(&marked(store, base, &marker)));
    server.await.unwrap();
}

/// Runs a production sign-in at `server`, a plain-HTTP fixture, so the
/// browser step is refused before any browser opens, and says whether its
/// start URL asked for credentials (`prompt=login`).
async fn sign_in_asks_for_credentials(server: &FederatedIdentity) -> bool {
    let app = tauri::test::mock_builder()
        .manage(crate::oauth_callback::OAuthCallbackHost::default())
        .build(crate::app_context())
        .unwrap();
    let snapshot = server
        .sign_in(app.handle(), LoginStart::default())
        .await
        .unwrap();
    assert_eq!(snapshot.failure, Some("browser-unavailable"));
    let login = server.0.logins.lock().unwrap().pop().unwrap();
    assert!(login.starts_with("http://"), "{login}");
    url::Url::parse(&login)
        .unwrap()
        .query_pairs()
        .any(|pair| pair == ("prompt".into(), "login".into()))
}

#[tokio::test]
async fn the_production_sign_in_sends_prompt_login_after_a_sign_out_and_a_restart() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let owner = marked(store.clone(), UNREACHABLE.into(), &marker);
    assert!(!sign_in_asks_for_credentials(&owner).await);
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    {
        let mut state = owner.state();
        owner.install_session(&mut state, session);
    }
    assert!(owner.sign_out(None).await.status == Status::SignedOut);
    assert!(sign_in_asks_for_credentials(&owner).await);
    let restarted = marked(store, UNREACHABLE.into(), &marker);
    assert!(sign_in_asks_for_credentials(&restarted).await);
}

#[tokio::test]
async fn a_restored_session_leaves_the_sign_out_mark_to_a_browser_sign_in() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    std::fs::write(&marker, b"").unwrap();
    let (base, server) = adapter(vec![
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    // The mark may be newer than the session: keep it.
    let owner = marked(store.clone(), base.clone(), &marker);
    assert!(owner.restore().await.status == Status::SignedIn);
    assert!(asks_for_credentials(&owner));
    assert!(marker.exists());
    // Another copy's browser sign-in removed the mark and saved its session:
    // a copy that signed out here adopts that session and stops asking.
    let other = marked(store.clone(), base, &marker);
    assert!(other.sign_out(None).await.status == Status::SignedOut);
    assert!(asks_for_credentials(&other));
    std::fs::remove_file(&marker).unwrap();
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    let app = tauri::test::mock_builder()
        .manage(crate::oauth_callback::OAuthCallbackHost::default())
        .build(crate::app_context())
        .unwrap();
    let snapshot = other
        .sign_in(app.handle(), LoginStart::default())
        .await
        .unwrap();
    assert!(snapshot.status == Status::SignedIn);
    assert!(!asks_for_credentials(&other));
    server.await.unwrap();
}

#[tokio::test]
async fn a_restore_checked_before_another_copys_sign_out_keeps_its_mark() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let (base, server) = adapter(vec![
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    // Copy A is signed in; copy B starts restoring the shared session.
    let a = marked(store.clone(), UNREACHABLE.into(), &marker);
    {
        let mut state = a.state();
        state.restored = true;
        a.install_session(&mut state, session);
    }
    let b = marked(store.clone(), base, &marker);
    let (held, reading) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *store.read_gate.lock().unwrap() = Some((held, released));
    let worker = b.clone();
    let restoring = tokio::spawn(async move { worker.restore().await });
    tokio::task::spawn_blocking(move || reading.recv().unwrap())
        .await
        .unwrap();
    // B has read the session; A signs out before B's check answers.
    assert!(a.sign_out(None).await.status == Status::SignedOut);
    assert!(marker.exists());
    release.send(()).unwrap();
    assert!(restoring.await.unwrap().status == Status::SignedIn);
    server.await.unwrap();
    assert!(marker.exists());
    assert!(asks_for_credentials(&b));
    // Both copies quit; the next launch has no session and still asks.
    drop((a, b));
    let fresh = marked(store, UNREACHABLE.into(), &marker);
    assert!(sign_in_asks_for_credentials(&fresh).await);
}

#[tokio::test]
async fn expiry_and_close_leave_the_next_sign_in_to_the_browsers_session() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let owner = marked(store.clone(), UNREACHABLE.into(), &marker);
    let mut expired = record();
    let session = Arc::get_mut(&mut expired).unwrap();
    session.record.expires_at = "2000-01-01T00:00:00Z".into();
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    *store.raw.lock().unwrap() = Some(expired.raw.clone());
    {
        let mut state = owner.state();
        state.restored = true;
        owner.install_session(&mut state, expired);
    }
    assert!(owner.restore().await.status == Status::ReauthenticationRequired);
    assert!(!asks_for_credentials(&owner));
    owner.close();
    assert!(!asks_for_credentials(&owner));
    assert!(!marker.exists());
}

#[tokio::test]
async fn cancel_releases_the_native_callback_before_a_replacement_login() {
    let owner = host(Arc::new(Memory::default()));
    let server = owner.0.fingerprint.as_str();
    let callbacks = crate::oauth_callback::OAuthCallbackHost::default();
    let url = "https://identity.example/v1/login/start";
    let attempt = callbacks
        .begin_federated(server, url.into(), |_| Ok(()), None)
        .unwrap();
    // A peer server's sign-in has its own slot and survives this server's cleanup.
    let peer = callbacks
        .begin_federated("peer", url.into(), |_| Ok(()), None)
        .unwrap();
    let guard = CallbackGuard(callbacks.clone(), attempt.id.clone());
    {
        let mut state = owner.state();
        state.restored = true;
        state.snapshot.status = Status::SigningIn;
        state.callback = Some((guard.clone(), url.into()));
    }
    assert_eq!(owner.sign_in_link().as_deref(), Some(url));
    owner.cancel_sign_in();
    assert_eq!(owner.sign_in_link(), None);
    let replacement = callbacks
        .begin_federated(server, url.into(), |_| Ok(()), None)
        .unwrap();
    owner.state().callback = Some((
        CallbackGuard(callbacks.clone(), replacement.id.clone()),
        url.into(),
    ));
    owner.clear_callback(&attempt.id);
    assert_eq!(
        owner.state().callback.as_ref().unwrap().0 .1,
        replacement.id
    );
    drop(guard); // The old future's cleanup cannot cancel the replacement.
    assert!(callbacks
        .begin_federated(server, url.into(), |_| Ok(()), None)
        .is_err());
    callbacks.cancel(&replacement.id).unwrap();
    let peer_url = url::Url::parse(&peer.callback_url).unwrap();
    let mut stream = tokio::net::TcpStream::connect(peer_url.authority())
        .await
        .unwrap();
    tokio::io::AsyncWriteExt::write_all(
        &mut stream,
        format!(
            "GET {}?code=peer HTTP/1.1\r\nHost: {}\r\n\r\n",
            peer_url.path(),
            peer_url.authority()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let parameters = callbacks.wait(&peer.id).await.unwrap().parameters;
    assert_eq!(parameters, [("code".to_string(), "peer".to_string())]);
}

#[test]
fn a_reported_browser_failure_stops_sign_in_but_a_hung_browser_does_not() {
    let ample = std::time::Duration::from_secs(10);
    assert_eq!(open_within(ample, || true), Ok(()));
    assert_eq!(open_within(ample, || false), Err("browser-unavailable"));
    let (release, held) = std::sync::mpsc::channel::<()>();
    let brief = std::time::Duration::from_millis(50);
    assert_eq!(open_within(brief, move || held.recv().is_err()), Ok(()));
    drop(release);
}

#[tokio::test]
async fn concurrent_absent_restore_reads_once_and_never_creates_an_account() {
    let store = Arc::new(Memory::default());
    let host = host(store.clone());
    let (a, b) = tokio::join!(host.restore(), host.restore());
    assert!(a.status == Status::SignedOut && b.status == Status::SignedOut);
    assert_eq!(store.reads.load(Ordering::SeqCst), 1);
    assert!(store.raw.lock().unwrap().is_none());
}

#[tokio::test]
async fn failed_sign_out_refuses_the_record_on_restart_until_deletion_succeeds() {
    let store = Arc::new(Memory::default());
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let host = host(store.clone());
    {
        let mut state = host.state();
        state.session = Some(session.clone());
        state.snapshot.status = Status::SignedIn;
        state.restored = true;
    }
    let old_revision = host.snapshot().revision;
    store.denied.store(true, Ordering::SeqCst);
    let signed_out = host.sign_out(None).await;
    assert!(signed_out.status == Status::Unavailable);
    assert_eq!(signed_out.failure, Some("storage-denied"));
    // Settings offers Sign out again for it.
    assert_eq!(serde_json::to_value(&signed_out).unwrap()["cleanup"], true);
    assert!(!host.current(&old_revision));
    assert!(host.state().session.is_none());
    assert_eq!(
        store.refusal.lock().unwrap().as_deref(),
        Some(session.record.revision.as_str())
    );
    let restart = super::tests::host(store.clone());
    assert!(restart.restore().await.status == Status::Unavailable);
    assert!(restart.state().session.is_none());
    store.denied.store(false, Ordering::SeqCst);
    assert!(restart.restore().await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
    assert!(store.refusal.lock().unwrap().is_none());
}

#[tokio::test]
async fn stale_cleanup_cannot_delete_a_replacement_session() {
    let store = Arc::new(Memory::default());
    let old = record();
    let newer = record();
    *store.raw.lock().unwrap() = Some(newer.raw.clone());
    *store.refusal.lock().unwrap() = Some(newer.record.revision.clone());
    let host = host(store.clone());
    assert_eq!(host.remove(old).await.unwrap_err().code, "session-changed");
    assert_eq!(
        store.raw.lock().unwrap().as_ref().unwrap().as_slice(),
        newer.raw.as_slice()
    );
    assert_eq!(
        store.refusal.lock().unwrap().as_deref(),
        Some(newer.record.revision.as_str())
    );
}

#[tokio::test]
async fn corrupt_storage_is_unavailable_and_public_snapshots_have_no_secret() {
    let store = Arc::new(Memory::default());
    *store.raw.lock().unwrap() = Some(Zeroizing::new(b"not a record".to_vec()));
    let host = host(store.clone());
    let snapshot = host.restore().await;
    assert!(snapshot.status == Status::Unavailable);
    assert_eq!(snapshot.failure, Some("storage-corrupt"));
    assert_eq!(
        store.raw.lock().unwrap().as_ref().unwrap().as_slice(),
        b"not a record"
    );
    let session = record();
    {
        let mut state = host.state();
        state.session = Some(session);
        state.snapshot.status = Status::SignedIn;
    }
    let public = serde_json::to_value(host.snapshot()).unwrap();
    assert_eq!(public.as_object().unwrap().len(), 12);
    assert!(!public.to_string().contains("fixture-session-token"));
}

#[tokio::test]
async fn sign_out_without_a_session_removes_a_bearer_record_without_ending_its_session() {
    let store = Arc::new(Memory::default());
    // Another copy's session, saved in the shared slot and not installed here.
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    let host = host(store.clone());
    assert!(host.sign_out(None).await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(revoked(&host).await, 0);
}

#[tokio::test]
async fn sign_out_clears_a_record_from_a_newer_build() {
    let store = Arc::new(Memory::default());
    let newer = serde_json::json!({
        "version": 3,
        "fingerprint": "from-a-newer-build",
        "revision": uuid::Uuid::new_v4().to_string(),
        "session_token": "fixture-session-token",
        "expires_at": "2099-01-01T00:00:00Z",
        "email": null,
        "field_from_the_future": true,
    });
    *store.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&newer).unwrap()));
    let host = host(store.clone());
    let restored = host.restore().await;
    assert!(restored.status == Status::Unavailable);
    assert_eq!(restored.failure, Some("storage-corrupt"));
    assert!(host.sign_out(None).await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
}

#[tokio::test]
async fn a_restore_that_fails_upstream_keeps_the_record_and_is_not_an_unfinished_sign_out() {
    let store = Arc::new(Memory::default());
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let (base, server) =
        adapter_with_status(vec![(503, serde_json::json!({"error":"unavailable"})); 3]).await;
    let host = at_adapter(store.clone(), base);
    let snapshot = host.restore().await;
    assert!(snapshot.status == Status::Unavailable);
    assert_eq!(snapshot.failure, Some("network-unavailable"));
    // Signing out would delete a session that may still be valid.
    assert_eq!(serde_json::to_value(&snapshot).unwrap()["cleanup"], false);
    assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*session.raw));
    server.await.unwrap();
}

#[tokio::test]
async fn local_expiry_retires_a_cached_session_without_sending_it_upstream() {
    let store = Arc::new(Memory::default());
    let mut expired = record();
    let session = Arc::get_mut(&mut expired).unwrap();
    session.record.expires_at = "2000-01-01T00:00:00Z".into();
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let host = host(store.clone());
    {
        let mut state = host.state();
        state.session = Some(expired);
        state.snapshot.status = Status::SignedIn;
        state.restored = true;
    }
    let revision = host.snapshot().revision;
    assert!(host.restore().await.status == Status::ReauthenticationRequired);
    assert!(!host.current(&revision));
    assert!(host.state().session.is_none());
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(revoked(&host).await, 0);
}

#[tokio::test]
async fn sign_out_of_buzz_revokes_nothing() {
    let (host, _) = signed_in_at(Arc::default(), UNREACHABLE.into(), "a@example.com");
    // Sign out of Buzz closes every server and removes their records itself.
    host.close();
    assert!(host.snapshot().status == Status::SignedOut);
    assert_eq!(revoked(&host).await, 0);
}

#[tokio::test]
async fn signing_out_of_a_session_borrowed_from_buzz_app_leaves_it_signed_in_there() {
    let store = Arc::new(Memory::default());
    store.borrowed.store(true, Ordering::SeqCst);
    let (host, _) = signed_in_at(store.clone(), UNREACHABLE.into(), "a@example.com");
    assert!(host.sign_out(None).await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(revoked(&host).await, 0);
}

#[tokio::test]
async fn signing_out_revokes_the_session_at_the_server_once_without_waiting() {
    use super::agent::tests::bounded;
    use tokio::io::AsyncWriteExt;
    // Kgoose answers a session's logout with a redirect to its identity
    // provider. Following it would wait on `followed`, which never answers,
    // as a retry would wait on the logout route.
    let followed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect = format!(
        "HTTP/1.1 302 Found\r\nLocation: http://{}/v2/logout\r\nContent-Length: 0\r\n\r\n",
        followed.local_addr().unwrap()
    );
    let failed = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n".to_owned();
    for reply in [redirect, failed] {
        let logout = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = Arc::new(Memory::default());
        let (host, session) = signed_in_at(
            store.clone(),
            format!("http://{}", logout.local_addr().unwrap()),
            "a@example.com",
        );
        // Sign-out returns before the server answers its logout.
        let snapshot = bounded(host.sign_out(None)).await;
        assert!(snapshot.status == Status::SignedOut);
        assert_eq!(snapshot.failure, None);
        assert!(store.raw.lock().unwrap().is_none());
        let (credential, mut stream) = logout_request(&logout).await;
        assert_eq!(credential, session.record.session_token);
        stream.write_all(reply.as_bytes()).await.unwrap();
        assert_eq!(bounded(revoked(&host)).await, 1);
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::SignedOut);
        assert_eq!(snapshot.failure, None);
    }
}

#[tokio::test]
async fn a_401_recheck_ends_only_a_session_the_adapter_refuses() {
    let (base, server) = adapter_with_status(vec![
        (
            200,
            serde_json::json!({"expires_at":"2099-01-01T00:00:00Z"}),
        ),
        (401, serde_json::json!({"error":"session_expired"})),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let host = at_adapter(store.clone(), base);
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    {
        let mut state = host.state();
        state.snapshot.revision = session.record.revision.clone();
        state.snapshot.status = Status::SignedIn;
        state.session = Some(session.clone());
        state.restored = true;
    }
    let revision = host.snapshot().revision;
    // A stale revision asks nothing.
    host.recheck("stale").await;
    host.recheck(&revision).await;
    assert!(host.current(&revision));
    assert!(host.snapshot().status == Status::SignedIn);
    host.recheck(&revision).await;
    assert!(!host.current(&revision));
    assert!(host.snapshot().status == Status::ReauthenticationRequired);
    assert!(host.state().session.is_none());
    assert!(store.raw.lock().unwrap().is_none());
    let seen = server.await.unwrap();
    assert_eq!(seen.len(), 2);
    assert!(seen
        .iter()
        .all(|wire| wire.target == "GET /mount/v1/session HTTP/1.1"));
}

#[tokio::test]
async fn account_changes_tell_expiry_and_refresh_from_sign_out_and_a_new_account() {
    let store = Arc::new(Memory::default());
    let host = host(store.clone());
    let changes = host.account_changes();
    let sign_in = |email: &str| {
        let mut state = host.state();
        host.signed_in(&mut state, Some(email.into()));
        changes.borrow().clone()
    };
    assert_eq!(sign_in("a@example.com"), Some(SessionChange::Refreshed));
    assert_eq!(sign_in("a@example.com"), Some(SessionChange::Refreshed));
    assert_eq!(
        sign_in("b@example.com"),
        Some(SessionChange::AccountChanged)
    );
    host.sign_out(None).await;
    assert_eq!(*changes.borrow(), Some(SessionChange::SignedOut));
    assert_eq!(sign_in("b@example.com"), Some(SessionChange::Refreshed));

    let mut expired = record();
    let session = Arc::get_mut(&mut expired).unwrap();
    session.record.expires_at = "2000-01-01T00:00:00Z".into();
    {
        let mut state = host.state();
        state.session = Some(expired);
        state.snapshot.status = Status::SignedIn;
        state.restored = true;
    }
    host.restore().await;
    assert_eq!(*changes.borrow(), Some(SessionChange::Expired));
    assert_eq!(host.state().account, Some(Some("b@example.com".into())));
}

#[test]
fn with_session_lends_the_token_only_while_signed_in() {
    let host = host(Arc::new(Memory::default()));
    assert!(host.with_session(|_, _, _| ()).is_none());
    host.state().session = Some(record());
    let revision = host.snapshot().revision;
    let lent = host.with_session(|token, current, _| (token.to_string(), current.to_owned()));
    assert_eq!(lent, Some(("fixture-session-token".into(), revision)));
    assert_ne!(
        host.agent_grant_key("owner", "a"),
        host.agent_grant_key("owner", "b")
    );
}

pub(super) struct Wire {
    pub(super) target: String,
    pub(super) headers: Vec<(String, String)>,
    pub(super) body: Vec<u8>,
}
pub(super) async fn adapter(
    replies: Vec<serde_json::Value>,
) -> (String, tokio::task::JoinHandle<Vec<Wire>>) {
    adapter_with_status(replies.into_iter().map(|reply| (200, reply)).collect()).await
}
pub(super) async fn adapter_with_status(
    replies: Vec<(u16, serde_json::Value)>,
) -> (String, tokio::task::JoinHandle<Vec<Wire>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/mount", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut seen = Vec::new();
        for (status, reply) in replies {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            let text = String::from_utf8(head).unwrap();
            let mut lines = text.split("\r\n");
            let target = lines.next().unwrap().to_owned();
            let headers: Vec<_> = lines
                .filter_map(|line| line.split_once(':'))
                .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
                .collect();
            let size: usize = headers
                .iter()
                .find(|(name, _)| name == "content-length")
                .map_or(0, |(_, value)| value.parse().unwrap());
            let mut body = vec![0; size];
            socket.read_exact(&mut body).await.unwrap();
            seen.push(Wire {
                target,
                headers,
                body,
            });
            // Lost reply: the server has received the complete request, then closes the connection.
            if status == 0 {
                continue;
            }
            let body = reply.to_string();
            let reason = match status {
                200 => "OK",
                401 => "Unauthorized",
                403 => "Forbidden",
                429 => "Too Many Requests",
                503 => "Service Unavailable",
                _ => "Fixture Response",
            };
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len(),
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
        seen
    });
    (base, task)
}
/// A loopback origin no connection reaches, so a logout there fails at once.
pub(super) const UNREACHABLE: &str = "http://127.0.0.1:0";
/// Waits for every logout `host` started, and says how many there were.
pub(super) async fn revoked(host: &FederatedIdentity) -> usize {
    let started = std::mem::take(&mut *host.0.revocations.lock().unwrap());
    let count = started.len();
    for revocation in started {
        revocation.await.unwrap();
    }
    count
}
/// Reads the next request at `listener`, which must be the logout route
/// carrying a session only in `X-BB-Session-Credential`. Returns that
/// session, and the stream to answer on.
pub(super) async fn logout_request(
    listener: &tokio::net::TcpListener,
) -> (String, tokio::net::TcpStream) {
    use tokio::io::AsyncReadExt;
    let (mut stream, _) = super::agent::tests::bounded(listener.accept())
        .await
        .unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await.unwrap());
    }
    let head = String::from_utf8(head).unwrap();
    let mut lines = head.split("\r\n");
    assert_eq!(lines.next(), Some("POST /api/v1/auth/logout HTTP/1.1"));
    let headers: Vec<_> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    assert!(
        headers
            .iter()
            .all(|(name, _)| name != "authorization" && name != "cookie"),
        "{head}"
    );
    let credentials: Vec<_> = headers
        .into_iter()
        .filter(|(name, _)| name == "x-bb-session-credential")
        .map(|(_, value)| value)
        .collect();
    assert_eq!(credentials.len(), 1, "{head}");
    (credentials[0].clone(), stream)
}
pub(super) fn at_adapter(store: Arc<Memory>, base: String) -> FederatedIdentity {
    let mut owner = host(store);
    // Plain loopback wire fixture only. Production Config::parse requires HTTPS.
    Arc::get_mut(&mut owner.0)
        .unwrap()
        .config
        .as_mut()
        .unwrap()
        .adapter_base = base;
    owner
}
// Accept a real loopback handoff without launching a browser; retain the FI guard.
async fn received_callback(owner: &FederatedIdentity) -> CallbackGuard {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let callbacks = crate::oauth_callback::OAuthCallbackHost::default();
    let attempt = callbacks
        .begin_federated(
            &owner.0.fingerprint,
            "https://identity.example/v1/login/start".into(),
            |_| Ok(()),
            Some("synthetic-browser".into()),
        )
        .unwrap();
    let guard = CallbackGuard(callbacks.clone(), attempt.id.clone());
    owner.state().callback = Some((guard.clone(), String::new()));
    let url = url::Url::parse(&attempt.callback_url).unwrap();
    let browser = async {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", url.port().unwrap()))
            .await
            .unwrap();
        stream
            .write_all(
                format!(
                    "GET {}?code=fixture HTTP/1.1\r\nHost: {}\r\n\r\n",
                    url.path(),
                    url.authority()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut html = String::new();
        stream.read_to_string(&mut html).await.unwrap();
        assert!(html.starts_with("HTTP/1.1 200"));
    };
    let (result, _) = tokio::join!(callbacks.wait(&attempt.id), browser);
    assert!(result.is_ok());
    guard
}

#[tokio::test]
async fn native_exchange_verification_persistence_and_restart_use_the_standard_contract() {
    let store = Arc::new(Memory::default());
    let (base,server) = adapter(vec![
        serde_json::json!({"session_token":"fixture-session-token","expires_at":"2099-01-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2098-12-31T19:00:00-05:00"}),
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ]).await;
    let owner = at_adapter(store.clone(), base.clone());
    let revision = owner.snapshot().revision;
    let guard = received_callback(&owner).await;
    owner
        .finish_login(
            "single-use-code",
            "native-handoff-secret",
            &revision,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(owner.state().callback.as_ref().unwrap().0 .1, guard.1);
    owner.clear_callback(&guard.1);
    assert!(owner.state().callback.is_none());
    let signed_in = owner.snapshot();
    assert!(signed_in.status == Status::SignedIn);
    assert!(signed_in.email.is_none());
    assert!(!serde_json::to_string(&signed_in)
        .unwrap()
        .contains("fixture-session-token"));
    let restarted = at_adapter(store, base);
    let restored = restarted.restore().await;
    assert!(restored.status == Status::SignedIn);
    assert_eq!(restored.revision, signed_in.revision);
    assert_eq!(restored.email.as_deref(), Some("a@example.com"));
    let seen = server.await.unwrap();
    assert_eq!(seen[0].target, "POST /mount/v1/login/exchange HTTP/1.1");
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&seen[0].body).unwrap(),
        serde_json::json!({"code":"single-use-code","handoff_secret":"native-handoff-secret"})
    );
    assert!(!seen[0]
        .headers
        .iter()
        .any(|(name, _)| name == "authorization"));
    for check in &seen[1..] {
        assert_eq!(check.target, "GET /mount/v1/session HTTP/1.1");
        assert_eq!(
            check
                .headers
                .iter()
                .filter(|(name, _)| name == "authorization")
                .collect::<Vec<_>>(),
            vec![&(
                "authorization".into(),
                "Bearer fixture-session-token".into()
            )]
        );
        assert!(!check
            .headers
            .iter()
            .any(|(name, _)| name == "x-bb-session-credential"));
    }
}
#[tokio::test]
async fn invalid_exchange_and_unequal_fractional_expiry_never_persist() {
    for (exchange, checks) in [
        (
            serde_json::json!({"session_token":"bad\nheader","expires_at":"2099-01-01T00:00:00Z"}),
            vec![],
        ),
        (
            serde_json::json!({"session_token":"fixture-session-token","expires_at":"2099-01-01T00:00:00.100Z"}),
            vec![serde_json::json!({"expires_at":"2099-01-01T00:00:00.200Z"})],
        ),
        (
            serde_json::json!({"session_token":"fixture-session-token","expires_at":"2099-01-01T00:00:00Z"}),
            vec![serde_json::json!({"expires_at":"invalid"})],
        ),
    ] {
        let store = Arc::new(Memory::default());
        let (base, server) = adapter(std::iter::once(exchange).chain(checks).collect()).await;
        let owner = at_adapter(store.clone(), base);
        assert!(owner
            .finish_login(
                "code",
                "secret",
                &owner.snapshot().revision,
                &CancellationToken::new()
            )
            .await
            .is_err());
        assert!(store.raw.lock().unwrap().is_none());
        server.await.unwrap();
    }
}
#[tokio::test]
async fn retirement_during_verification_prevents_late_installation() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (started, observed) = tokio::sync::oneshot::channel();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut started = Some(started);
    let mut held = Some(held);
    let server = tokio::spawn(async move {
        for n in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            if n == 0 {
                let text = String::from_utf8(head).unwrap();
                let length: usize = text
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|size| size.trim().parse().unwrap())
                    })
                    .unwrap();
                let mut body = vec![0; length];
                socket.read_exact(&mut body).await.unwrap();
            } else {
                started.take().unwrap().send(()).unwrap();
                let _ = held.take().unwrap().await;
            }
            let body = if n == 0 {
                r#"{"session_token":"fixture-session-token","expires_at":"2099-01-01T00:00:00Z"}"#
            } else {
                r#"{"expires_at":"2099-01-01T00:00:00Z"}"#
            };
            let _ = socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
            if n == 1 {
                break;
            }
        }
    });
    let store = Arc::new(Memory::default());
    let owner = at_adapter(store.clone(), base);
    let worker = owner.clone();
    let revision = owner.snapshot().revision;
    let cancel = owner.cancellation_for(&revision).unwrap();
    let login = tokio::spawn(async move {
        worker
            .finish_login("code", "secret", &revision, &cancel)
            .await
    });
    observed.await.unwrap();
    owner.sign_out(None).await;
    let _ = release.send(());
    assert!(login.await.unwrap().is_err());
    assert!(owner.snapshot().status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
    server.await.unwrap();
}

#[tokio::test]
async fn concurrent_failed_restores_share_one_attempt_then_recover_after_cooldown() {
    use super::agent::tests::{issuer_gated, settled};
    use futures_util::FutureExt;
    let store = Arc::new(Memory::default());
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    let (held, reached) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    let mut replies = vec![(503, serde_json::json!({"error":"unavailable"})); 3];
    replies.push((
        200,
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z", "email":"a@example.com"}),
    ));
    let (base, served) = issuer_gated(replies, 0, Some((held, released))).await;
    let owner = at_adapter(store.clone(), base);
    let first_owner = owner.clone();
    let first = tokio::spawn(async move { first_owner.restore().await });
    reached.await.unwrap();
    let second = owner.restore();
    let third = owner.restore();
    let fourth = owner.restore();
    tokio::pin!(second, third, fourth);
    // Poll each caller while the first verification is held. Each has entered
    // restore admission and is queued on the owner's operation lock.
    assert!(second.as_mut().now_or_never().is_none());
    assert!(third.as_mut().now_or_never().is_none());
    assert!(fourth.as_mut().now_or_never().is_none());
    release.send(()).unwrap();
    let (first, second, third, fourth) = tokio::join!(first, second, third, fourth);
    assert!([first.unwrap(), second, third, fourth]
        .iter()
        .all(|snapshot| snapshot.status == Status::Unavailable));
    assert_eq!(store.reads.load(Ordering::SeqCst), 1);
    assert!(owner.restore().await.status == Status::Unavailable);
    assert_eq!(store.reads.load(Ordering::SeqCst), 1);
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(2)).await;
    tokio::time::resume();
    assert!(owner.restore().await.status == Status::SignedIn);
    assert_eq!(store.reads.load(Ordering::SeqCst), 2);
    assert_eq!(
        settled(served).await.len(),
        4,
        "one bounded failed attempt and one recovery verification"
    );
}

#[tokio::test]
async fn sign_out_during_shared_restore_prevents_late_installation() {
    use super::agent::tests::{issuer_gated, settled};
    use futures_util::FutureExt;
    let store = Arc::new(Memory::default());
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    let (held, reached) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    let (base, served) = issuer_gated(
        vec![(
            200,
            serde_json::json!({"expires_at":"2099-01-01T00:00:00Z", "email":"a@example.com"}),
        )],
        0,
        Some((held, released)),
    )
    .await;
    let owner = at_adapter(store.clone(), base);
    let first_owner = owner.clone();
    let restoring = tokio::spawn(async move { first_owner.restore().await });
    reached.await.unwrap();
    let queued = owner.restore();
    tokio::pin!(queued);
    assert!(queued.as_mut().now_or_never().is_none());
    let retiring = owner.begin_sign_out(None).unwrap();
    release.send(()).unwrap();
    let (restored, queued, signed_out) =
        tokio::join!(restoring, queued, owner.finish_sign_out(retiring));
    assert!(restored.unwrap().status == Status::SignedOut);
    assert!(queued.status == Status::SignedOut && signed_out.status == Status::SignedOut);
    assert!(owner.state().session.is_none());
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(settled(served).await.len(), 1);
}

#[test]
fn expiry_warning_leads_by_72_hours_or_half_the_lifetime() {
    const HOUR: i64 = 60 * 60;
    let issued = 1_000_000;
    let week = issued + 7 * 24 * HOUR;
    assert_eq!(warning_at(issued, week), week - 72 * HOUR);
    let shift = issued + 8 * HOUR;
    assert_eq!(warning_at(issued, shift), issued + 4 * HOUR);
    // Records saved before issue time was kept warn 72 hours ahead.
    assert_eq!(warning_at(0, week), week - 72 * HOUR);
}

#[test]
fn expiry_watch_follows_the_wall_clock_across_sleep() {
    use std::time::Duration;
    let (warn, expires) = (1_000, 2_000);
    assert_eq!(
        due(0, warn, expires, false),
        Due::Wait(Duration::from_secs(60))
    );
    assert_eq!(
        due(990, warn, expires, false),
        Due::Wait(Duration::from_secs(10))
    );
    assert_eq!(due(warn, warn, expires, false), Due::Warn);
    assert_eq!(
        due(1_990, warn, expires, true),
        Due::Wait(Duration::from_secs(10))
    );
    assert_eq!(due(expires, warn, expires, true), Due::Expire);
    // Waking past both points ends the session without a stale warning.
    assert_eq!(due(5_000, warn, expires, false), Due::Expire);
}

/// Signed in at `base`, which serves both the adapter and the identity origin.
pub(super) fn signed_in_at(
    store: Arc<Memory>,
    base: String,
    email: &str,
) -> (FederatedIdentity, Arc<Session>) {
    let origin = url::Url::parse(&base)
        .unwrap()
        .origin()
        .ascii_serialization();
    let mut host = at_adapter(store.clone(), base);
    Arc::get_mut(&mut host.0)
        .unwrap()
        .config
        .as_mut()
        .unwrap()
        .identity_origin = origin;
    let mut current = record();
    let session = Arc::get_mut(&mut current).unwrap();
    session.record.email = Some(email.into());
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    *store.raw.lock().unwrap() = Some(current.raw.clone());
    {
        let mut state = host.state();
        state.restored = true;
        host.install_session(&mut state, current.clone());
    }
    (host, current)
}

#[tokio::test]
async fn signing_in_adopts_a_session_another_copy_saved() {
    let (base, server) = adapter(vec![
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let host = at_adapter(store.clone(), base);
    assert!(host.restore().await.status == Status::SignedOut);
    // Another Buzz copy sharing the item signs in after this one restored.
    let other = record();
    *store.raw.lock().unwrap() = Some(other.raw.clone());
    // The fixture's plain-HTTP login URL fails a browser sign-in at once.
    let app = tauri::test::mock_builder()
        .manage(crate::oauth_callback::OAuthCallbackHost::default())
        .build(crate::app_context())
        .unwrap();
    let snapshot = host
        .sign_in(app.handle(), LoginStart::default())
        .await
        .unwrap();
    assert!(snapshot.status == Status::SignedIn);
    assert_eq!(snapshot.failure, None);
    assert_eq!(snapshot.revision, other.record.revision);
    assert_eq!(snapshot.email.as_deref(), Some("a@example.com"));
    let seen = server.await.unwrap();
    assert_eq!(seen[0].target, "GET /mount/v1/session HTTP/1.1");
}

#[tokio::test]
async fn a_sign_out_during_the_shared_item_read_ends_signed_out() {
    use futures_util::FutureExt;
    let (base, server) = adapter(vec![
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let host = at_adapter(store.clone(), base);
    assert!(host.restore().await.status == Status::SignedOut);
    // Another Buzz copy sharing the item signs in after this one restored.
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    let (held, reading) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *store.read_gate.lock().unwrap() = Some((held, released));
    let app = tauri::test::mock_builder()
        .manage(crate::oauth_callback::OAuthCallbackHost::default())
        .build(crate::app_context())
        .unwrap();
    let (worker, handle) = (host.clone(), app.handle().clone());
    let signing_in =
        tokio::spawn(async move { worker.sign_in(&handle, LoginStart::default()).await });
    tokio::task::spawn_blocking(move || reading.recv().unwrap())
        .await
        .unwrap();
    let signing_out = host.finish_sign_out(host.begin_sign_out(None).unwrap());
    tokio::pin!(signing_out);
    // Sign-in holds the operation lock, so the sign-out's cleanup waits.
    assert!(signing_out.as_mut().now_or_never().is_none());
    release.send(()).unwrap();
    let (signed_in, signed_out) = tokio::join!(signing_in, signing_out);
    let signed_in = signed_in.unwrap().unwrap();
    assert!(signed_in.status == Status::SignedOut && signed_out.status == Status::SignedOut);
    assert!(host.state().session.is_none());
    assert!(store.raw.lock().unwrap().is_none());
    // Both have returned, so a verification would have been answered by now.
    assert!(!server.is_finished(), "the shared record was verified");
    server.abort();
}

#[tokio::test]
async fn a_sign_out_refuses_a_restore_begun_before_it() {
    let (base, server) = adapter(vec![
        serde_json::json!({"expires_at":"2099-01-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let host = at_adapter(store.clone(), base);
    assert!(host.restore().await.status == Status::SignedOut);
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    // As sign-in does once it finds another copy's session, before restoring.
    let attempt = {
        let mut state = host.state();
        state.restored = false;
        state.restore_attempt
    };
    let (_, revision) = host.begin_sign_out(None).unwrap();
    host.restore_locked(attempt).await;
    let snapshot = host.snapshot();
    assert!(snapshot.status == Status::SignedOut);
    assert_eq!(snapshot.revision, revision);
    assert!(host.state().session.is_none());
    assert!(!server.is_finished(), "the shared record was verified");
    server.abort();
}

#[tokio::test]
async fn signing_out_after_another_copy_ended_or_replaced_the_session_is_signed_out() {
    let mut replacement = record();
    let session = Arc::get_mut(&mut replacement).unwrap();
    session.record.session_token = "newer-session-token".into();
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    for newer in [None, Some(replacement)] {
        let logout = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = Arc::new(Memory::default());
        let (host, current) = signed_in_at(
            store.clone(),
            format!("http://{}", logout.local_addr().unwrap()),
            "a@example.com",
        );
        // Another Buzz copy sharing the item signed out, or in again.
        *store.raw.lock().unwrap() = newer.as_ref().map(|session| session.raw.clone());
        let snapshot = host.sign_out(None).await;
        assert!(snapshot.status == Status::SignedOut);
        assert_eq!(snapshot.failure, None);
        assert_eq!(
            store.raw.lock().unwrap().as_deref(),
            newer.as_ref().map(|session| &*session.raw)
        );
        // This copy's session is revoked, never the newer one.
        let (credential, _) = logout_request(&logout).await;
        assert_eq!(credential, current.record.session_token);
        assert_eq!(super::agent::tests::bounded(revoked(&host)).await, 1);
    }
}

#[tokio::test]
async fn an_expired_session_ends_without_removing_a_newer_one_another_copy_saved() {
    let mut expired = record();
    let session = Arc::get_mut(&mut expired).unwrap();
    session.record.expires_at = "2000-01-01T00:00:00Z".into();
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    let newer = record();
    // Another Buzz copy replaced the record; or the removal itself fails.
    for (stored, denied) in [(&newer, false), (&expired, true)] {
        let store = Arc::new(Memory::default());
        *store.raw.lock().unwrap() = Some(stored.raw.clone());
        store.denied.store(denied, Ordering::SeqCst);
        let host = host(store.clone());
        {
            let mut state = host.state();
            state.session = Some(expired.clone());
            state.snapshot.status = Status::SignedIn;
            state.restored = true;
        }
        let snapshot = host.restore().await;
        let cleanup = serde_json::to_value(&snapshot).unwrap()["cleanup"].clone();
        if denied {
            assert!(snapshot.status == Status::Unavailable);
            assert_eq!(snapshot.failure, Some("storage-denied"));
            assert_eq!(cleanup, true);
        } else {
            assert!(snapshot.status == Status::ReauthenticationRequired);
            assert_eq!(snapshot.failure, Some("reauthentication-required"));
            assert_eq!(cleanup, false);
        }
        assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*stored.raw));
    }
}

#[tokio::test]
async fn the_expiry_watch_warns_then_ends_the_session_at_expiry() {
    let store = Arc::new(Memory::default());
    let (host, _) = signed_in_at(
        store.clone(),
        "https://identity.example".into(),
        "a@example.com",
    );
    let now = now().unwrap();
    let mut short = record();
    let session = Arc::get_mut(&mut short).unwrap();
    session.issued_at = now - 2;
    session.record.expires_at = chrono::DateTime::from_timestamp(now + 2, 0)
        .unwrap()
        .to_rfc3339();
    session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
    *store.raw.lock().unwrap() = Some(short.raw.clone());
    let mut changes = host.0.changes.subscribe();
    {
        let mut state = host.state();
        host.reset(&mut state);
        host.install_session(&mut state, short);
    }
    assert!(!host.snapshot().expiring);
    let warned = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        changes.wait_for(|snapshot| snapshot.expiring),
    )
    .await
    .is_ok();
    assert!(warned);
    assert!(host.snapshot().status == Status::SignedIn);
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        changes.wait_for(|snapshot| snapshot.status == Status::ReauthenticationRequired),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(host.state().session.is_none());
    // The retired record is removed after the retirement is published.
    let _operation = host.0.operation.lock().await;
    assert!(store.raw.lock().unwrap().is_none());
}

#[tokio::test]
async fn signing_in_again_keeps_the_session_until_the_new_one_is_installed() {
    let (base, server) = adapter(vec![
        serde_json::json!({"session_token":"renewed-session-token","expires_at":"2099-02-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2099-02-01T00:00:00Z","email":"a@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let (host, old) = signed_in_at(store.clone(), base, "a@example.com");
    let guard = received_callback(&host).await;
    let changes = host.account_changes();
    let retirements = host.retirements();
    let revision = host.snapshot().revision;
    let cancel = {
        let mut state = host.state();
        let cancel = state.cancellation.child_token();
        host.set_renewal(&mut state, Some(cancel.clone()));
        cancel
    };
    assert!(host.snapshot().renewing);
    // The old session still lends its token while the browser flow runs.
    assert_eq!(
        host.with_session(|token, _, _| token.to_string())
            .as_deref(),
        Some("fixture-session-token")
    );
    host.finish_login("code", "secret", &revision, &cancel)
        .await
        .unwrap();
    assert_eq!(host.renewed(&revision, &cancel, Ok(())), Ok(()));
    let snapshot = host.snapshot();
    assert!(snapshot.status == Status::SignedIn);
    assert_ne!(snapshot.revision, revision);
    assert_eq!(snapshot.expires_at.as_deref(), Some("2099-02-01T00:00:00Z"));
    assert!(host.state().renewal.is_none());
    assert!(!snapshot.renewing);
    assert_eq!(host.state().callback.as_ref().unwrap().0 .1, guard.1);
    assert_eq!(
        host.with_session(|token, _, _| token.to_string())
            .as_deref(),
        Some("renewed-session-token")
    );
    assert_ne!(store.raw.lock().unwrap().as_deref(), Some(&*old.raw));
    assert_eq!(*changes.borrow(), Some(SessionChange::Refreshed));
    assert_eq!(host.retirements(), retirements);
    host.retire(Status::SignedOut, None);
    assert!(host.state().callback.is_none());
    server.await.unwrap();
}

#[tokio::test]
async fn a_canceled_or_failed_renewal_leaves_the_session_intact() {
    let (base, server) =
        adapter_with_status(vec![(400, serde_json::json!({"error":"invalid_grant"}))]).await;
    let store = Arc::new(Memory::default());
    let (host, old) = signed_in_at(store.clone(), base, "a@example.com");
    let revision = host.snapshot().revision;
    let renew = || {
        let mut state = host.state();
        let cancel = state.cancellation.child_token();
        host.set_renewal(&mut state, Some(cancel.clone()));
        cancel
    };
    let changes = host.0.changes.subscribe();

    let canceled = renew();
    // The snapshot says the renewal is waiting, so a remounted page can too.
    assert!(host.snapshot().renewing);
    assert!(changes.borrow().renewing);
    host.cancel_sign_in();
    assert!(canceled.is_cancelled());
    assert!(!host.snapshot().renewing);
    assert!(!changes.borrow().renewing);
    let result = host
        .finish_login("code", "secret", &revision, &canceled)
        .await;
    assert_eq!(host.renewed(&revision, &canceled, result), Ok(()));

    let failed = renew();
    assert!(host.snapshot().renewing);
    let result = host
        .finish_login("code", "secret", &revision, &failed)
        .await;
    assert!(result.is_err());
    // Only the caller hears about it; the snapshot's failure is for others.
    assert!(host.renewed(&revision, &failed, result).is_err());
    assert!(!host.snapshot().renewing);

    let snapshot = host.snapshot();
    assert!(snapshot.status == Status::SignedIn);
    assert_eq!(snapshot.revision, revision);
    assert!(snapshot.failure.is_none());
    assert!(host.state().renewal.is_none());
    assert!(Arc::ptr_eq(host.state().session.as_ref().unwrap(), &old));
    assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*old.raw));
    server.await.unwrap();
}

#[tokio::test]
async fn a_wrong_account_purpose_login_keeps_the_session_and_agent_grants() {
    use super::agent::grant::{tests::MemoryGrants, Grant, GrantStore};
    let (base, server) = adapter(vec![
        serde_json::json!({"session_credential":"other-session-token","expires_at":"2099-02-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2099-02-01T00:00:00Z","email":"b@example.com"}),
    ]).await;
    let store = Arc::new(Memory::default());
    let (host, old) = signed_in_at(store.clone(), base, "a@example.com");
    let grants = Arc::new(MemoryGrants::default());
    let tokens = super::agent::tests::requiring(host.clone(), grants.clone());
    let (owner, agent) = ("b".repeat(64), "c".repeat(64));
    let listed = (owner.clone(), agent.clone());
    tokens.watch(move || Ok(vec![listed.clone()]));
    grants
        .write(
            &host.agent_grant_key(&owner, &agent),
            &Grant::new(
                owner,
                agent,
                "a@example.com".into(),
                "issuer".into(),
                "working-grant".into(),
            ),
        )
        .unwrap();
    let before = grants.0.lock().unwrap().clone();
    let revision = host.snapshot().revision;
    let retirements = host.retirements();
    let cancel = host.state().cancellation.child_token();
    let result = host
        .finish_login_flow("code", "secret", &revision, &cancel, None, true)
        .await;
    assert_eq!(
        result.err().map(|failure| failure.code),
        Some("login-refused")
    );
    assert_eq!(host.snapshot().revision, revision);
    assert_eq!(host.snapshot().email.as_deref(), Some("a@example.com"));
    assert_eq!(host.retirements(), retirements);
    assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*old.raw));
    assert_eq!(*grants.0.lock().unwrap(), before);
    server.await.unwrap();
}

#[tokio::test]
async fn a_renewal_into_another_account_retires_derived_state() {
    let (base, server) = adapter(vec![
        serde_json::json!({"session_token":"other-session-token","expires_at":"2099-02-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2099-02-01T00:00:00Z","email":"b@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let (host, _) = signed_in_at(store, base, "a@example.com");
    let changes = host.account_changes();
    let retirements = host.retirements();
    let revision = host.snapshot().revision;
    let cancel = host.state().cancellation.child_token();
    host.finish_login("code", "secret", &revision, &cancel)
        .await
        .unwrap();
    assert_eq!(*changes.borrow(), Some(SessionChange::AccountChanged));
    assert_eq!(host.retirements(), retirements + 1);
    assert_eq!(host.snapshot().email.as_deref(), Some("b@example.com"));
    server.await.unwrap();
}

/// Holds `host`'s renewal into b@example.com once its record is saved over
/// `shared`, another copy's record (with none, `host`'s own), runs
/// `meanwhile`, then lets it finish.
async fn renewal_held_after_saving(
    shared: Option<Arc<Session>>,
    meanwhile: impl FnOnce(&FederatedIdentity, &Memory),
) -> (
    FederatedIdentity,
    Arc<Memory>,
    Arc<Session>,
    String,
    Result<(), Failure>,
) {
    let (base, server) = adapter(vec![
        serde_json::json!({"session_token":"other-session-token","expires_at":"2099-02-01T00:00:00Z"}),
        serde_json::json!({"expires_at":"2099-02-01T00:00:00Z","email":"b@example.com"}),
    ])
    .await;
    let store = Arc::new(Memory::default());
    let (host, old) = signed_in_at(store.clone(), base, "a@example.com");
    if let Some(shared) = shared {
        *store.raw.lock().unwrap() = Some(shared.raw.clone());
    }
    let revision = host.snapshot().revision;
    let cancel = {
        let mut state = host.state();
        let cancel = state.cancellation.child_token();
        state.renewal = Some(cancel.clone());
        cancel
    };
    let (held, saved) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *store.compare_gate.lock().unwrap() = Some((held, released));
    let worker = host.clone();
    let (login_revision, login_cancel) = (revision.clone(), cancel.clone());
    let login = tokio::spawn(async move {
        worker
            .finish_login("code", "secret", &login_revision, &login_cancel)
            .await
    });
    tokio::task::spawn_blocking(move || saved.recv().unwrap())
        .await
        .unwrap();
    meanwhile(&host, &store);
    release.send(()).unwrap();
    let result = login.await.unwrap();
    server.await.unwrap();
    (host, store, old, revision, result)
}

#[tokio::test]
async fn a_renewal_past_its_commit_point_ignores_cancel() {
    let (host, store, old, revision, result) =
        renewal_held_after_saving(None, |host, _| host.cancel_sign_in()).await;
    // Cancel came too late to stop it, so it completes whole.
    assert!(result.is_ok());
    let snapshot = host.snapshot();
    assert!(snapshot.status == Status::SignedIn);
    assert_ne!(snapshot.revision, revision);
    assert_eq!(snapshot.email.as_deref(), Some("b@example.com"));
    let current = host.state().session.clone().unwrap();
    assert!(!Arc::ptr_eq(&current, &old));
    assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*current.raw));
}

#[tokio::test]
async fn a_renewal_whose_session_ends_while_saving_is_refused_even_if_rollback_fails() {
    let (host, store, old, _, result) = renewal_held_after_saving(None, |host, store| {
        // The session ends (as sign-out does) and storage starts failing.
        host.retire(Status::SignedOut, None);
        store.denied.store(true, Ordering::SeqCst);
    })
    .await;
    assert!(result.is_err());
    assert!(host.state().session.is_none());
    // The replacement is still stored, but refused before anything else.
    assert_ne!(store.raw.lock().unwrap().as_deref(), Some(&*old.raw));
    store.denied.store(false, Ordering::SeqCst);
    let restarted = at_adapter(store.clone(), "https://identity.example".into());
    assert!(restarted.restore().await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
}

#[tokio::test]
async fn a_stale_renewal_saves_over_the_session_another_copy_left() {
    // Another Buzz copy sharing the item renewed, or signed out, since this
    // copy restored.
    for other in [Some(record()), None] {
        let (base, server) = adapter(vec![
            serde_json::json!({"session_token":"renewed-session-token","expires_at":"2099-02-01T00:00:00Z"}),
            serde_json::json!({"expires_at":"2099-02-01T00:00:00Z","email":"a@example.com"}),
        ])
        .await;
        let store = Arc::new(Memory::default());
        let (host, _) = signed_in_at(store.clone(), base, "a@example.com");
        *store.raw.lock().unwrap() = other.as_ref().map(|session| session.raw.clone());
        let revision = host.snapshot().revision;
        let cancel = {
            let mut state = host.state();
            let cancel = state.cancellation.child_token();
            state.renewal = Some(cancel.clone());
            cancel
        };
        let result = host
            .finish_login("code", "secret", &revision, &cancel)
            .await;
        assert_eq!(host.renewed(&revision, &cancel, result), Ok(()));
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::SignedIn);
        assert_ne!(snapshot.revision, revision);
        let current = host.state().session.clone().unwrap();
        assert_eq!(current.record.session_token, "renewed-session-token");
        assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*current.raw));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn a_renewal_ended_after_saving_puts_back_the_session_it_replaced() {
    // Another Buzz copy renewed since this one restored.
    let other = record();
    let (host, store, _, _, result) = renewal_held_after_saving(Some(other.clone()), |host, _| {
        host.retire(Status::SignedOut, None);
    })
    .await;
    assert_eq!(result.unwrap_err().code, "session-changed");
    assert!(host.state().session.is_none());
    // The other copy's record is back, not this copy's old one.
    assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*other.raw));
}

#[test]
fn speech_signs_in_at_the_server_of_the_community_it_bills() {
    // The built-in server, as a build with no descriptor has.
    let first = config::compiled(None, None, None)
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    assert!(first.is_built_in());
    let build = with_customers(first, Vec::new(), true);
    let server = |community: &str| crate::speech::community_server(&build, community);
    // A Builderlab customer's community transcribes at its own server.
    let block = server("wss://buzz.block.builderlab.xyz").unwrap();
    let config = block.config().unwrap();
    assert_eq!(config.id, "bb-block");
    assert_eq!(config.identity_origin, "https://block.builderlab.xyz");
    assert_eq!(config.api_base_path, "/api/goose/");
    // Any other community stays with the build's server.
    let other = server("wss://relay.example").unwrap();
    assert!(other.is(&build));
    // Not a relay URL: no server.
    assert!(server("not a relay").is_none());
}

/// Endings are kept beside the sign-out mark, so a restart still shows why
/// the last sign-ins ended; they hold codes and times, never the session.
/// Erasing everything Buzz stores removes them, saved session or not.
#[tokio::test]
async fn each_sign_out_is_remembered_across_a_restart_until_erased() {
    let dir = tempfile::tempdir().unwrap();
    // Endings sit beside the sign-out mark (`FederatedIdentity::build`).
    let path = dir.path().join("account.signed-out");
    let open = |store: Arc<Memory>| {
        FederatedIdentity::build(
            host(Arc::new(Memory::default())).0.config.clone(),
            "fingerprint".into(),
            "account".into(),
            store,
            Vec::new(),
            None,
            Some(path.clone()),
        )
    };
    let store = Arc::new(Memory::default());
    let first = open(store.clone());
    // Signed in and out twice: two endings, not one.
    for _ in 0..2 {
        // Saved, as a sign-in saves it before installing it.
        let session = record();
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        {
            let mut state = first.state();
            state.restored = true;
            first.install_session(&mut state, session);
        }
        first.sign_out(None).await;
    }
    let endings = first.snapshot().endings;
    let reasons: Vec<_> = endings.iter().map(|ending| ending.reason).collect();
    assert_eq!(reasons, [endings::Reason::SignedOut; 2]);
    // Signing out again with no session is not another ending.
    first.sign_out(None).await;
    assert_eq!(first.snapshot().endings.len(), 2);
    let saved = dir.path().join("account.endings");
    assert!(!std::fs::read_to_string(&saved)
        .unwrap()
        .contains("fixture-session-token"));
    assert_eq!(open(store.clone()).snapshot().endings, endings);
    drop(first);
    // No session is saved now; erasing still removes the list.
    store::remove_all(dir.path().into()).unwrap();
    assert!(!saved.exists());
    assert!(open(store).snapshot().endings.is_empty());
}

/// An ending says what is known about it: a session past its lifetime has
/// expired even when the server was never asked, and a record found
/// already marked for removal ended some way this copy didn't see. An
/// ending this copy saw is recorded once, even when its record's first
/// removal fails.
#[tokio::test]
async fn each_ending_says_only_what_is_known_about_it() {
    let reasons = |host: &FederatedIdentity| {
        host.snapshot()
            .endings
            .iter()
            .map(|ending| ending.reason)
            .collect::<Vec<_>>()
    };
    let expired = || {
        let mut expired = record();
        let session = Arc::get_mut(&mut expired).unwrap();
        session.record.expires_at = "2000-01-01T00:00:00Z".into();
        session.raw = Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
        expired
    };
    let signed_in = |owner: &FederatedIdentity, session| {
        let mut state = owner.state();
        state.restored = true;
        state.session = Some(session);
        state.snapshot.status = Status::SignedIn;
        state.snapshot.revision.clone()
    };
    let store = Arc::new(Memory::default());
    let session = expired();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let owner = host(store);
    let revision = signed_in(&owner, session);
    // A granted call got 401; the check finds the lifetime over locally.
    owner.recheck(&revision).await;
    assert_eq!(reasons(&owner), [endings::Reason::Expired]);
    // The record's first removal finds storage busy and keeps its refusal
    // mark. Removing it on the next restore is the same ending.
    let store = Arc::new(Memory::default());
    let session = expired();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    store.busy.store(true, Ordering::SeqCst);
    let owner = host(store.clone());
    let revision = signed_in(&owner, session);
    owner.recheck(&revision).await;
    assert!(owner.snapshot().cleanup);
    assert!(store.refusal.lock().unwrap().is_some());
    store.busy.store(false, Ordering::SeqCst);
    owner.state().restored = false;
    assert!(owner.restore().await.status == Status::SignedOut);
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(reasons(&owner), [endings::Reason::Expired]);
    // Another copy (or this one, before a restart) began removing it.
    let store = Arc::new(Memory::default());
    let marked = record();
    *store.raw.lock().unwrap() = Some(marked.raw.clone());
    *store.refusal.lock().unwrap() = Some(marked.record.revision.clone());
    let restarted = host(store);
    assert!(restarted.restore().await.status == Status::SignedOut);
    assert_eq!(reasons(&restarted), [endings::Reason::AlreadyEnded]);
}

/// Two running copies of Buzz on one profile: one secure store and one
/// list of endings, each with its own state, signed in to `session`.
fn two_copies(
    store: &Arc<Memory>,
    base: &str,
    marker: &std::path::Path,
    session: &Arc<Session>,
) -> [(FederatedIdentity, String); 2] {
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    [(); 2].map(|()| {
        let copy = marked(store.clone(), base.into(), marker);
        let revision = {
            let mut state = copy.state();
            state.restored = true;
            state.session = Some(session.clone());
            state.snapshot.status = Status::SignedIn;
            state.snapshot.revision.clone()
        };
        (copy, revision)
    })
}
/// The reasons saved beside `marker`, which every copy shares.
fn saved_reasons(marker: &std::path::Path) -> Vec<endings::Reason> {
    endings::load(Some(&marker.with_extension("endings")))
        .iter()
        .map(|ending| ending.reason)
        .collect()
}
/// The reasons `copy` shows in Settings, which should be the saved list.
fn shown_reasons(copy: &FederatedIdentity) -> Vec<endings::Reason> {
    copy.snapshot()
        .endings
        .iter()
        .map(|ending| ending.reason)
        .collect()
}
/// A restore found the saved sign-in unusable for `failure`: it asks for a
/// new sign-in, and lists why as the one recent sign-in event.
#[track_caller]
fn assert_unusable(snapshot: &Snapshot, failure: &'static str) {
    assert!(matches!(snapshot.status, Status::ReauthenticationRequired));
    assert_eq!(snapshot.failure, Some(failure));
    let listed: Vec<_> = snapshot
        .endings
        .iter()
        .map(|ending| (ending.reason, ending.failure.as_deref()))
        .collect();
    assert_eq!(listed, [(endings::Reason::Unusable, Some(failure))]);
}
fn denied() -> (u16, serde_json::Value) {
    (401, serde_json::json!({"error": "session_expired"}))
}

/// A saved sign-in that can't be used here stays saved for the next sign-in
/// to replace, so every copy and every launch finds it
/// again. It is listed once.
#[tokio::test]
async fn a_saved_sign_in_that_cannot_be_used_is_listed_once() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    // Saved bound to a device key; this build signs in without one.
    let mut bound: Record = serde_json::from_slice(&record().raw).unwrap();
    bound.version = 2;
    bound.dpop_mode = Some(config::DpopMode::Software);
    bound.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
    *store.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&bound).unwrap()));
    let open = || marked(store.clone(), UNREACHABLE.into(), &marker);
    let lists_it_once = |copy: FederatedIdentity| async move {
        assert_unusable(&copy.restore().await, "credential-mode-changed");
    };
    // Two running copies, then a restart.
    let [first, second] = [(); 2].map(|()| open());
    lists_it_once(first).await;
    lists_it_once(second).await;
    lists_it_once(open()).await;
    assert_eq!(saved_reasons(&marker), [endings::Reason::Unusable]);
}

/// A saved sign-in whose sign-out couldn't remove it (it keeps its
/// refusal mark) has already ended: a launch that can't use it (another
/// sign-in mode, or its key missing) doesn't list it as unusable, and the
/// launch that removes it lists it once, as already ended.
#[tokio::test]
async fn an_ended_sign_in_that_cannot_be_used_is_not_listed_as_unusable() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let ended = record();
    let mut bound: Record = serde_json::from_slice(&ended.raw).unwrap();
    bound.version = 2;
    bound.dpop_mode = Some(config::DpopMode::Software);
    bound.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
    *store.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&bound).unwrap()));
    *store.refusal.lock().unwrap() = Some(ended.record.revision.clone());
    let open = || marked(store.clone(), UNREACHABLE.into(), &marker);
    let snapshot = open().restore().await;
    assert!(matches!(snapshot.status, Status::ReauthenticationRequired));
    assert_eq!(snapshot.failure, Some("credential-mode-changed"));
    assert!(snapshot.endings.is_empty());
    // Saved for this sign-in mode, but its device key is missing.
    #[cfg(target_os = "macos")]
    {
        let snapshot = bound_host(store.clone(), "https://identity.example".into())
            .restore()
            .await;
        assert_eq!(snapshot.failure, Some("device-key-unavailable"));
        assert!(snapshot.endings.is_empty());
    }
    // The same sign-in, read by a build it was saved for.
    *store.raw.lock().unwrap() = Some(ended.raw.clone());
    assert!(open().restore().await.status == Status::SignedOut);
    assert_eq!(saved_reasons(&marker), [endings::Reason::AlreadyEnded]);
}

/// Each copy holding a session sees its lifetime end, from its own
/// timer; only the one whose removal of the record wins records it.
#[tokio::test]
async fn an_expiry_every_copy_sees_is_one_entry() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let mut session = record();
    let expired = Arc::get_mut(&mut session).unwrap();
    expired.record.expires_at = "2000-01-01T00:00:00Z".into();
    expired.raw = Zeroizing::new(serde_json::to_vec(&expired.record).unwrap());
    let copies = two_copies(&store, UNREACHABLE, &marker, &session);
    for (copy, _) in &copies {
        assert!(copy.restore().await.status == Status::ReauthenticationRequired);
    }
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(saved_reasons(&marker), [endings::Reason::Expired]);
    // The copy whose removal lost shows the entry the other one saved.
    for (copy, _) in &copies {
        assert_eq!(shown_reasons(copy), [endings::Reason::Expired]);
    }
}

/// The server ends a session two copies hold: each finds out from its own
/// request (a 401 checked again, an assertion refused), and it is one
/// entry.
#[tokio::test]
async fn a_session_the_server_ended_for_every_copy_is_one_entry() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let (base, server) = adapter_with_status(vec![denied(), denied()]).await;
    let [(first, revision), (second, _)] = two_copies(&store, &base, &marker, &record());
    first.recheck(&revision).await;
    second.discovered("wss://relay.example", true);
    let identity = crate::identity::IdentityHost::fixture();
    let url = url::Url::parse("https://relay.example/events").unwrap();
    let refused = second.assertion_for_relay(&identity, &url).await;
    assert_eq!(refused.err().as_deref(), Some("reauthentication-required"));
    server.await.unwrap();
    for copy in [&first, &second] {
        assert!(copy.snapshot().status == Status::ReauthenticationRequired);
        assert_eq!(shown_reasons(copy), [endings::Reason::EndedByServer]);
    }
    assert_eq!(saved_reasons(&marker), [endings::Reason::EndedByServer]);
}

/// Signing out in both copies is one sign-out. So is one copy's sign-out
/// that couldn't remove the record, whose Try again then finds it gone
/// because the other copy signed out: that copy shows the entry the other
/// one saved without Settings being reopened.
#[tokio::test]
async fn a_sign_out_in_every_copy_is_one_entry() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let copies = two_copies(&store, UNREACHABLE, &marker, &record());
    for (copy, _) in &copies {
        assert!(copy.sign_out(None).await.status == Status::SignedOut);
    }
    assert_eq!(saved_reasons(&marker), [endings::Reason::SignedOut]);
    for (copy, _) in &copies {
        assert_eq!(shown_reasons(copy), [endings::Reason::SignedOut]);
    }
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let [(stuck, _), (other, _)] = two_copies(&store, UNREACHABLE, &marker, &record());
    store.contended.store(true, Ordering::SeqCst);
    assert!(stuck.sign_out(None).await.cleanup);
    store.contended.store(false, Ordering::SeqCst);
    assert!(other.sign_out(None).await.status == Status::SignedOut);
    assert_eq!(saved_reasons(&marker), [endings::Reason::SignedOut]);
    assert!(shown_reasons(&stuck).is_empty());
    let retried = stuck.sign_out(None).await;
    assert!(retried.status == Status::SignedOut && !retried.cleanup);
    assert_eq!(shown_reasons(&stuck), [endings::Reason::SignedOut]);
}

/// Two copies sign out at once. The winner's removal lands first, so the
/// other copy finds the record gone and reads the list before the winner
/// saves its entry. Settings reads the list again and shows it.
#[tokio::test]
async fn settings_shows_the_ending_a_copy_saves_after_the_other_read_the_list() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let path = marker.with_extension("endings");
    let store = Arc::new(Memory::default());
    let [(_, _), (loser, _)] = two_copies(&store, UNREACHABLE, &marker, &record());
    // The winner's removal lands.
    *store.raw.lock().unwrap() = None;
    assert!(loser.sign_out(None).await.status == Status::SignedOut);
    assert!(shown_reasons(&loser).is_empty());
    // Then the winner saves why it ended.
    let at = protocol::now().unwrap();
    endings::push(
        &mut Vec::new(),
        Some(&path),
        at,
        endings::Reason::SignedOut,
        None,
    );
    loser.for_settings().await;
    assert_eq!(shown_reasons(&loser), [endings::Reason::SignedOut]);
    // An entry this copy couldn't save, newer than the saved list, stays.
    let unsaved = endings::Ending {
        at: "2099-01-01T00:00:00Z".into(),
        reason: endings::Reason::Expired,
        failure: None,
        record: None,
    };
    loser.state().snapshot.endings.push(unsaved);
    loser.for_settings().await;
    assert_eq!(
        shown_reasons(&loser),
        [endings::Reason::SignedOut, endings::Reason::Expired]
    );
}

/// One copy signs out and revokes the session; the other copy's next
/// request is then denied by the server. That is the same ending, a
/// sign-out, in one entry: in two copies, and in one copy whose removal
/// of the record failed before the server denied it.
#[tokio::test]
async fn a_sign_out_the_server_then_denies_is_one_sign_out() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let (base, server) = adapter_with_status(vec![denied()]).await;
    let [(first, _), (second, revision)] = two_copies(&store, &base, &marker, &record());
    first.sign_out(None).await;
    second.recheck(&revision).await;
    server.await.unwrap();
    assert!(second.snapshot().status == Status::ReauthenticationRequired);
    assert_eq!(saved_reasons(&marker), [endings::Reason::SignedOut]);
    for copy in [&first, &second] {
        assert_eq!(shown_reasons(copy), [endings::Reason::SignedOut]);
    }
    // One copy: the removal can't even mark the record refused, so the
    // next restore checks it, the server denies it, and that removal wins.
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let (base, server) = adapter_with_status(vec![denied()]).await;
    let [(owner, _), _] = two_copies(&store, &base, &marker, &record());
    store.contended.store(true, Ordering::SeqCst);
    assert!(owner.sign_out(None).await.cleanup);
    assert!(store.refusal.lock().unwrap().is_none());
    assert!(saved_reasons(&marker).is_empty());
    store.contended.store(false, Ordering::SeqCst);
    owner.state().restored = false;
    assert!(owner.restore().await.status == Status::ReauthenticationRequired);
    server.await.unwrap();
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(saved_reasons(&marker), [endings::Reason::SignedOut]);
}

/// A saved sign-in that runs out of time while the server is asked about
/// it has expired; the server's answer doesn't make it ended by the server.
#[tokio::test]
async fn a_sign_in_that_expires_during_its_check_has_expired() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let expires = protocol::now().unwrap() + 2;
    let mut session = record();
    let fixture = Arc::get_mut(&mut session).unwrap();
    fixture.record.expires_at = chrono::DateTime::from_timestamp(expires, 0)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    fixture.raw = Zeroizing::new(serde_json::to_vec(&fixture.record).unwrap());
    let store = Arc::new(Memory::default());
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/mount", listener.local_addr().unwrap());
    // Answers the check only once the session's lifetime is over.
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(socket.read_u8().await.unwrap());
        }
        while protocol::now().unwrap() <= expires {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let body = r#"{"error":"session_expired"}"#;
        socket
            .write_all(
                format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });
    let owner = at_adapter(store, base);
    assert!(owner.restore().await.status == Status::ReauthenticationRequired);
    server.await.unwrap();
    let ending = owner.snapshot().endings.pop().unwrap();
    assert_eq!(ending.reason, endings::Reason::Expired);
    assert_eq!(ending.failure, None);
}

/// A saved sign-in that still can't be checked is one entry, however often
/// it is checked again. A restore between two runs of checks that can't
/// finish isn't an ending, so the second run adds nothing to the saved list
/// (`endings::save`), and Settings shows that list.
#[tokio::test]
async fn a_saved_sign_in_that_still_cant_be_checked_is_one_entry() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    // The check asks three times before it reports the network unavailable.
    let unavailable = || vec![(503, serde_json::json!({"error": "unavailable"})); 3];
    let restored = (
        200,
        serde_json::json!({"expires_at": "2099-01-01T00:00:00Z", "email": null}),
    );
    let (base, server) =
        adapter_with_status([unavailable(), unavailable(), vec![restored], unavailable()].concat())
            .await;
    let owner = marked(store, base, &marker);
    let restore = || async {
        owner.state().restore_retry_at = None;
        owner.restore().await
    };
    restore().await;
    restore().await;
    assert_eq!(saved_reasons(&marker), [endings::Reason::NotConfirmed]);
    assert!(restore().await.status == Status::SignedIn);
    owner.state().restored = false;
    assert!(restore().await.status == Status::Unavailable);
    server.await.unwrap();
    assert_eq!(saved_reasons(&marker), [endings::Reason::NotConfirmed]);
    assert_eq!(shown_reasons(&owner), [endings::Reason::NotConfirmed]);
}

/// A caller dropped while the record of the session it retired is being
/// removed, as a cancelled relay read or upload drops it, doesn't lose why
/// the session ended: the removal still records it.
#[tokio::test]
async fn an_ending_is_recorded_when_its_caller_is_dropped_mid_removal() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let session = record();
    *store.raw.lock().unwrap() = Some(session.raw.clone());
    let owner = marked(store.clone(), UNREACHABLE.into(), &marker);
    {
        let mut state = owner.state();
        owner.install_session(&mut state, session.clone());
        state.restored = true;
    }
    let (held, reached) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *store.remove_gate.lock().unwrap() = Some((held, released));
    let worker = owner.clone();
    let signing_out = tokio::spawn(async move { worker.sign_out(None).await });
    tokio::task::spawn_blocking(move || reached.recv().unwrap())
        .await
        .unwrap();
    signing_out.abort();
    let _ = signing_out.await;
    release.send(()).unwrap();
    for _ in 0..200 {
        if !saved_reasons(&marker).is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(store.raw.lock().unwrap().is_none());
    assert_eq!(saved_reasons(&marker), [endings::Reason::SignedOut]);
    assert_eq!(shown_reasons(&owner), [endings::Reason::SignedOut]);
}

/// After a restart, a check that can't finish adds to an unconfirmed entry
/// saved within the day, and is listed again when that entry is older
/// (offline on Monday, then again on Friday), with its own time.
#[tokio::test]
async fn a_check_that_cannot_finish_a_day_after_the_last_one_is_listed_again() {
    for (age, listed) in [(5 * 24 * 60 * 60, 2), (60 * 60, 1)] {
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join("account.signed-out");
        let path = marker.with_extension("endings");
        let earlier = protocol::now().unwrap() - age;
        endings::push(
            &mut Vec::new(),
            Some(&path),
            earlier,
            endings::Reason::NotConfirmed,
            Some("network-unavailable"),
        );
        // This launch finds the saved sign-in and still can't check it.
        let store = Arc::new(Memory::default());
        *store.raw.lock().unwrap() = Some(record().raw.clone());
        let unavailable = vec![(503, serde_json::json!({"error": "unavailable"})); 3];
        let (base, server) = adapter_with_status(unavailable).await;
        let restarted = marked(store, base, &marker);
        assert!(restarted.restore().await.status == Status::Unavailable);
        server.await.unwrap();
        let saved = endings::load(Some(&path));
        assert_eq!(saved.len(), listed, "{age} s after the saved entry");
        assert!(saved
            .iter()
            .all(|ending| ending.reason == endings::Reason::NotConfirmed));
        assert_eq!(restarted.snapshot().endings, saved);
    }
}

/// A copy whose check can't finish lists it again after another copy
/// signed out and back in, though less than a day after its last entry:
/// the sign-out the other copy saved ended that run.
#[tokio::test]
async fn a_check_that_cannot_finish_after_another_copy_signed_out_is_listed_again() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let store = Arc::new(Memory::default());
    let [(open, _), (other, _)] = two_copies(&store, UNREACHABLE, &marker, &record());
    let failure = Some("network-timeout");
    open.note_ending(&mut open.state(), endings::Reason::NotConfirmed, failure);
    assert!(other.sign_out(None).await.status == Status::SignedOut);
    *store.raw.lock().unwrap() = Some(record().raw.clone());
    open.note_ending(&mut open.state(), endings::Reason::NotConfirmed, failure);
    let listed = [
        endings::Reason::NotConfirmed,
        endings::Reason::SignedOut,
        endings::Reason::NotConfirmed,
    ];
    assert_eq!(saved_reasons(&marker), listed);
    assert_eq!(shown_reasons(&open), listed);
}

/// A copy whose checks keep failing lists one again a day after the saved
/// entry, and the next one joins it; a check less than a day after a run
/// saved earlier joins that run.
#[tokio::test]
async fn a_copy_lists_a_check_that_still_cannot_finish_a_day_after_the_saved_entry() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("account.signed-out");
    let path = marker.with_extension("endings");
    let day_ago = protocol::now().unwrap() - endings::RUN;
    let failure = Some("network-unavailable");
    endings::push(
        &mut Vec::new(),
        Some(&path),
        day_ago,
        endings::Reason::NotConfirmed,
        failure,
    );
    let owner = marked(Arc::new(Memory::default()), UNREACHABLE.into(), &marker);
    let mut state = owner.state();
    for _ in 0..2 {
        owner.note_ending(&mut state, endings::Reason::NotConfirmed, failure);
    }
    drop(state);
    assert_eq!(saved_reasons(&marker), [endings::Reason::NotConfirmed; 2]);
    // A check less than a day after a run saved earlier (by another copy,
    // or before a restart) joins it: the day counts from that entry.
    let other = tempfile::tempdir().unwrap();
    let marker = other.path().join("account.signed-out");
    let earlier = protocol::now().unwrap() - endings::RUN + 60 * 60;
    endings::push(
        &mut Vec::new(),
        Some(&marker.with_extension("endings")),
        earlier,
        endings::Reason::NotConfirmed,
        failure,
    );
    let joined = marked(Arc::new(Memory::default()), UNREACHABLE.into(), &marker);
    joined.note_ending(&mut joined.state(), endings::Reason::NotConfirmed, failure);
    assert_eq!(saved_reasons(&marker), [endings::Reason::NotConfirmed]);
    assert_eq!(shown_reasons(&joined), [endings::Reason::NotConfirmed]);
}

#[cfg(target_os = "macos")]
fn bound_host(store: Arc<Memory>, base: String) -> FederatedIdentity {
    let mut owner = at_adapter(store, base.clone());
    let config = Arc::get_mut(&mut owner.0).unwrap().config.as_mut().unwrap();
    let url = url::Url::parse(&base).unwrap();
    config.identity_origin = url.origin().ascii_serialization();
    config.api_base_path = format!("{}/", url.path().trim_end_matches('/'));
    config.dpop = Some(config::DpopMode::Software);
    owner
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn bound_exchange_restore_and_sign_out_keep_then_retire_the_same_device_key() {
    let expires = "2099-01-01T00:00:00Z";
    let token = "v".repeat(43);
    let (base, seen) = adapter(vec![
        serde_json::json!({"token_type":"DPoP","session_token":token,"expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({}),
    ])
    .await;
    let memory = Arc::new(Memory::default());
    let owner = bound_host(memory.clone(), base.clone());
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    let handle = key.handle().to_owned();
    let revision = owner.snapshot().revision;
    owner
        .finish_bound_login(
            "code",
            "secret",
            &revision,
            &CancellationToken::new(),
            Some(key),
        )
        .await
        .unwrap();
    let record: Record =
        serde_json::from_slice(memory.raw.lock().unwrap().as_ref().unwrap()).unwrap();
    assert_eq!(record.version, 2);
    assert_eq!(record.device_key.as_deref(), Some(handle.as_str()));
    assert!(owner.with_session(|_, _, _| ()).is_none());
    assert!(owner.device_bound(&owner.snapshot().revision));
    assert!(owner.snapshot().device_bound);
    assert!(!owner.device_bound("another-revision"));
    let restored = bound_host(memory.clone(), base);
    assert!(matches!(restored.restore().await.status, Status::SignedIn));
    assert_eq!(
        restored.state().session.as_ref().unwrap().record.device_key,
        record.device_key
    );
    restored.sign_out(None).await;
    let requests = std::mem::take(&mut *restored.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    assert!(dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_err());
    let requests = seen.await.unwrap();
    assert_eq!(requests.len(), 4);
    let claims = |index: usize| -> serde_json::Value {
        let proof = &requests[index]
            .headers
            .iter()
            .find(|(name, _)| name == "dpop")
            .unwrap()
            .1;
        serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(proof.split('.').nth(1).unwrap())
                .unwrap(),
        )
        .unwrap()
    };
    assert!(claims(0).get("ath").is_none());
    assert_eq!(
        claims(1)["ath"],
        URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
    );
    assert_ne!(claims(1)["jti"], claims(2)["jti"]);
    assert!(requests[3].target.contains("/v1/auth/logout"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn credential_mode_change_and_missing_device_key_require_fresh_login_without_network_fallback(
) {
    for bound_record in [false, true] {
        let memory = Arc::new(Memory::default());
        let mut record: Record = serde_json::from_slice(&record().raw).unwrap();
        if bound_record {
            record.version = 2;
            record.dpop_mode = Some(config::DpopMode::Software);
            record.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
        }
        *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&record).unwrap()));
        let mut owner = host(memory.clone());
        if !bound_record {
            Arc::get_mut(&mut owner.0)
                .unwrap()
                .config
                .as_mut()
                .unwrap()
                .dpop = Some(config::DpopMode::Software);
        }
        assert_unusable(&owner.restore().await, "credential-mode-changed");
        assert!(owner.state().restored);
        assert!(owner.authorization().is_none());
        assert!(memory.raw.lock().unwrap().is_some());
    }
    let memory = Arc::new(Memory::default());
    let mut record: Record = serde_json::from_slice(&record().raw).unwrap();
    record.version = 2;
    record.dpop_mode = Some(config::DpopMode::Software);
    record.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
    *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&record).unwrap()));
    let owner = bound_host(memory, "https://identity.example".into());
    assert_unusable(&owner.restore().await, "device-key-unavailable");
    assert!(owner.state().restored);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn removing_an_old_record_keeps_a_referenced_key_and_removing_the_last_record_retires_it() {
    let memory = Arc::new(Memory::default());
    let owner = bound_host(memory.clone(), "https://identity.example".into());
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    key.retain();
    let mut record: Record = serde_json::from_slice(&record().raw).unwrap();
    record.version = 2;
    record.dpop_mode = Some(config::DpopMode::Software);
    record.device_key = Some(key.handle().to_owned());
    let raw = Zeroizing::new(serde_json::to_vec(&record).unwrap());
    let old = Arc::new(Session {
        record,
        raw,
        issued_at: 0,
        key: Some(key.clone()),
    });
    let mut newer: Record = serde_json::from_slice(&old.raw).unwrap();
    newer.revision = uuid::Uuid::new_v4().to_string();
    let raw = Zeroizing::new(serde_json::to_vec(&newer).unwrap());
    *memory.raw.lock().unwrap() = Some(raw.clone());
    assert_eq!(owner.remove(old).await.unwrap_err().code, "session-changed");
    assert!(dpop::DeviceKey::load(key.handle(), config::DpopMode::Software).is_ok());
    let current = Arc::new(Session {
        record: newer,
        raw,
        issued_at: 0,
        key: Some(key.clone()),
    });
    owner.remove(current).await.unwrap();
    assert!(dpop::DeviceKey::load(key.handle(), config::DpopMode::Software).is_err());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn recovery_lease_revokes_its_temporary_session_after_the_last_request_owner_drops() {
    let (base, seen) = adapter(vec![serde_json::json!({"token_type":"DPoP","session_token":"v".repeat(43),"expires_at":"2099-01-01T00:00:00Z"}), serde_json::json!({})]).await;
    let owner = bound_host(Arc::new(Memory::default()), base.clone());
    let login = owner.recovery_login(&base).await.unwrap().unwrap();
    let handle = login.key.handle().to_owned();
    let auth = login.exchange("code", "secret").await.unwrap();
    let active_request = auth.clone();
    drop(auth);
    drop(login);
    assert!(dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_ok());
    drop(active_request);
    let requests = seen.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[1].target.contains("/v1/auth/logout"));
}

// Use the real authority/profile storage identity; only replace its I/O boundary.
fn mode_host(memory: Arc<Memory>, base: &str, mode: Option<config::DpopMode>) -> FederatedIdentity {
    let mut config = host(Arc::new(Memory::default())).config().unwrap().clone();
    let url = url::Url::parse(base).unwrap();
    config.identity_origin = url.origin().ascii_serialization();
    config.adapter_base = base.to_owned();
    config.api_base_path = format!("{}/", url.path().trim_end_matches('/'));
    config.dpop = mode;
    let mut owner =
        FederatedIdentity::open(Some(config), "mode-regression", Vec::new(), false).unwrap();
    Arc::get_mut(&mut owner.0).unwrap().store = memory;
    owner
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn enabling_dpop_then_signing_out_does_not_restore_a_bearer_after_rollback() {
    let expires = "2099-01-01T00:00:00Z";
    let (base, server) = adapter(vec![
        serde_json::json!({"token_type":"DPoP","session_token":"new-bound-token","expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({}), // Superseded bearer logout.
        serde_json::json!({}), // Bound logout.
    ]).await;
    let memory = Arc::new(Memory::default());
    let bearer = mode_host(memory.clone(), &base, None);
    let mut old: Record = serde_json::from_slice(&record().raw).unwrap();
    old.fingerprint = bearer.0.fingerprint.clone();
    *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&old).unwrap()));
    let bound = mode_host(memory.clone(), &base, Some(config::DpopMode::Software));
    assert_eq!(bearer.0.account, bound.0.account);
    let snapshot = bound.restore().await;
    assert_eq!(snapshot.failure, Some("credential-mode-changed"));
    assert!(bound.state().restored);
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    let handle = key.handle().to_owned();
    bound
        .finish_bound_login(
            "code",
            "secret",
            &snapshot.revision,
            &CancellationToken::new(),
            Some(key),
        )
        .await
        .unwrap();
    let requests = std::mem::take(&mut *bound.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    bound.sign_out(None).await;
    let requests = std::mem::take(&mut *bound.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    assert!(memory.raw.lock().unwrap().is_none());
    let rollback = mode_host(memory, &base, None);
    assert!(matches!(rollback.restore().await.status, Status::SignedOut));
    assert!(rollback.authorization().is_none());
    assert!(dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_err());
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 4);
    assert!(requests[2].target.contains("/v1/auth/logout"));
    assert!(
        requests[2]
            .headers
            .iter()
            .any(|(name, value)| name == "x-bb-session-credential"
                && value == "fixture-session-token")
    );
    assert!(requests[3]
        .headers
        .iter()
        .any(|(name, value)| name == "authorization" && value == "DPoP new-bound-token"));
}

#[tokio::test]
async fn switching_key_modes_keeps_one_slot_and_sign_out_prevents_rollback_restore() {
    use config::DpopMode::{SecureEnclave, Software};
    // This checks the storage/mode boundary without needing a signed app or enclave hardware.
    for (before, after) in [(Software, SecureEnclave), (SecureEnclave, Software)] {
        let memory = Arc::new(Memory::default());
        let original = mode_host(memory.clone(), "https://identity.example", Some(before));
        let mut old: Record = serde_json::from_slice(&record().raw).unwrap();
        old.version = 2;
        old.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
        old.dpop_mode = Some(before);
        old.fingerprint = original.0.fingerprint.clone();
        *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&old).unwrap()));
        let changed = mode_host(memory.clone(), "https://identity.example", Some(after));
        assert_eq!(original.0.account, changed.0.account);
        let snapshot = changed.restore().await;
        assert_eq!(snapshot.failure, Some("credential-mode-changed"));
        assert!(matches!(snapshot.status, Status::ReauthenticationRequired));
        assert!(changed.state().restored);
        assert!(changed.authorization().is_none());
        changed.sign_out(None).await;
        assert!(memory.raw.lock().unwrap().is_none());
        let rollback = mode_host(memory, "https://identity.example", Some(before));
        assert!(matches!(rollback.restore().await.status, Status::SignedOut));
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_bound_exchange_that_fails_to_verify_is_signed_out_before_its_key_is_released() {
    let expires = "2099-01-01T00:00:00Z";
    let (base, seen) = adapter_with_status(vec![
        (
            200,
            serde_json::json!({"token_type":"DPoP","session_token":"orphan-token","expires_at":expires}),
        ),
        (401, serde_json::json!({"error":"invalid_dpop_proof"})),
        (200, serde_json::json!({})),
    ])
    .await;
    let memory = Arc::new(Memory::default());
    let owner = bound_host(memory.clone(), base);
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    let handle = key.handle().to_owned();
    let revision = owner.snapshot().revision;
    let failure = owner
        .finish_bound_login(
            "code",
            "secret",
            &revision,
            &CancellationToken::new(),
            Some(key),
        )
        .await
        .unwrap_err();
    assert_eq!(failure.code, "invalid-dpop-proof");
    assert!(memory.raw.lock().unwrap().is_none());
    let requests = tokio::time::timeout(std::time::Duration::from_secs(10), seen)
        .await
        .expect("the orphaned session is signed out")
        .unwrap();
    assert!(requests[2].target.contains("/v1/auth/logout"));
    assert!(requests[2]
        .headers
        .iter()
        .any(|(name, value)| name == "authorization" && value == "DPoP orphan-token"));
    // The key goes only after the logout request, and off the async workers.
    for _ in 0..100 {
        if dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_err() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the unsaved key was not deleted");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_bound_login_saved_but_not_installed_is_signed_out_before_its_key_is_deleted() {
    let expires = "2099-01-01T00:00:00Z";
    let (base, seen) = adapter(vec![
        serde_json::json!({"token_type":"DPoP","session_token":"saved-token","expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({}),
    ])
    .await;
    let memory = Arc::new(Memory::default());
    let owner = bound_host(memory.clone(), base);
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    let handle = key.handle().to_owned();
    let revision = owner.snapshot().revision;
    let gate = owner.gate_install_for_test();
    let login = {
        let owner = owner.clone();
        tokio::spawn(async move {
            owner
                .finish_bound_login(
                    "code",
                    "secret",
                    &revision,
                    &CancellationToken::new(),
                    Some(key),
                )
                .await
        })
    };
    gate.reached.notified().await;
    // The sign-in ends while its session is saved and not yet installed.
    owner.sign_out_for_test();
    gate.resume.notify_one();
    assert_eq!(login.await.unwrap().unwrap_err().code, "session-changed");
    assert!(memory.raw.lock().unwrap().is_none());
    let requests = tokio::time::timeout(std::time::Duration::from_secs(10), seen)
        .await
        .expect("the saved session is signed out")
        .unwrap();
    assert!(requests[2].target.contains("/v1/auth/logout"));
    assert!(requests[2]
        .headers
        .iter()
        .any(|(name, value)| name == "authorization" && value == "DPoP saved-token"));
    // Exactly one logout: the revocation, not also the guard.
    assert_eq!(requests.len(), 3);
    for _ in 0..100 {
        if dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_err() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the unsaved key was not deleted");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn restore_asks_for_sign_in_when_the_issuer_keeps_refusing_the_bound_proof() {
    let expires = "2099-01-01T00:00:00Z";
    let bad_proof = (401, serde_json::json!({"error":"invalid_dpop_proof"}));
    let bad_request = (400, serde_json::json!({"error":"invalid_request"}));
    let ok = (200, serde_json::json!({"expires_at":expires}));
    // A refusal that passes on the signed-again retry restores the session.
    for (replies, signed_in) in [
        (vec![bad_proof.clone(), ok], true),
        (vec![bad_proof.clone(), bad_proof], false),
        (vec![bad_request.clone(), bad_request], false),
    ] {
        let (base, seen) = adapter_with_status(replies).await;
        let memory = Arc::new(Memory::default());
        let owner = bound_host(memory.clone(), base);
        let key = dpop::DeviceKey::create(config::DpopMode::Software).unwrap();
        key.retain();
        let mut stored: Record = serde_json::from_slice(&record().raw).unwrap();
        stored.version = 2;
        stored.device_key = Some(key.handle().to_owned());
        stored.dpop_mode = Some(config::DpopMode::Software);
        stored.fingerprint = owner.0.fingerprint.clone();
        stored.expires_at = expires.into();
        *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&stored).unwrap()));
        let snapshot = owner.restore().await;
        assert_eq!(seen.await.unwrap().len(), 2);
        if signed_in {
            assert!(matches!(snapshot.status, Status::SignedIn));
            assert!(snapshot.endings.is_empty());
        } else {
            assert_unusable(&snapshot, "dpop-refused");
            assert!(owner.state().restored);
            assert!(owner.authorization().is_none());
            // As for a missing key, the new sign-in replaces and retires the record.
            assert!(memory.raw.lock().unwrap().is_some());
        }
        key.retire().unwrap();
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn disabling_dpop_retires_the_stored_bound_credential_and_its_key() {
    let expires = "2099-01-01T00:00:00Z";
    let (base, server) = adapter(vec![
        serde_json::json!({"session_token":"new-bearer-token","expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({}), // Superseded bound logout.
        serde_json::json!({}), // Bearer logout.
    ])
    .await;
    let memory = Arc::new(Memory::default());
    let bound = mode_host(memory.clone(), &base, Some(config::DpopMode::Software));
    let key = dpop::DeviceKey::create(config::DpopMode::Software).unwrap();
    key.retain();
    let handle = key.handle().to_owned();
    let mut old: Record = serde_json::from_slice(&record().raw).unwrap();
    old.version = 2;
    old.device_key = Some(handle.clone());
    old.dpop_mode = Some(config::DpopMode::Software);
    old.fingerprint = bound.0.fingerprint.clone();
    *memory.raw.lock().unwrap() = Some(Zeroizing::new(serde_json::to_vec(&old).unwrap()));
    drop(key);
    let bearer = mode_host(memory.clone(), &base, None);
    let snapshot = bearer.restore().await;
    assert_eq!(snapshot.failure, Some("credential-mode-changed"));
    bearer
        .finish_login(
            "code",
            "secret",
            &snapshot.revision,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    let requests = std::mem::take(&mut *bearer.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    assert!(dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_err());
    bearer.sign_out(None).await;
    let requests = std::mem::take(&mut *bearer.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    let rollback = mode_host(memory, &base, Some(config::DpopMode::Software));
    assert!(matches!(rollback.restore().await.status, Status::SignedOut));
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 4);
    assert!(requests[2].target.contains("/v1/auth/logout"));
    assert!(requests[2]
        .headers
        .iter()
        .any(|(name, value)| name == "authorization" && value == "DPoP fixture-session-token"));
    assert!(requests[3]
        .headers
        .iter()
        .any(|(name, value)| name == "x-bb-session-credential" && value == "new-bearer-token"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn replacing_another_copys_record_also_retires_the_in_memory_bound_key() {
    let expires = "2099-01-01T00:00:00Z";
    let (base, server) = adapter(vec![
        serde_json::json!({"token_type":"DPoP","session_token":"replacement","expires_at":expires}),
        serde_json::json!({"expires_at":expires}),
        serde_json::json!({}),
        serde_json::json!({}),
    ])
    .await;
    let memory = Arc::new(Memory::default());
    let owner = mode_host(memory.clone(), &base, Some(config::DpopMode::Software));
    let saved = |token: &str| {
        let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
        key.retain();
        let mut record: Record = serde_json::from_slice(&record().raw).unwrap();
        record.version = 2;
        record.device_key = Some(key.handle().to_owned());
        record.dpop_mode = Some(config::DpopMode::Software);
        record.fingerprint = owner.0.fingerprint.clone();
        record.session_token = token.to_owned();
        let raw = Zeroizing::new(serde_json::to_vec(&record).unwrap());
        Arc::new(Session {
            key: Some(key),
            record,
            raw,
            issued_at: 0,
        })
    };
    let held = saved("held-session");
    let other = saved("other-copy-session");
    owner.state().session = Some(held.clone());
    *memory.raw.lock().unwrap() = Some(other.raw.clone());
    let key = Arc::new(dpop::DeviceKey::create(config::DpopMode::Software).unwrap());
    let handle = key.handle().to_owned();
    owner
        .finish_bound_login(
            "code",
            "secret",
            &owner.snapshot().revision,
            &CancellationToken::new(),
            Some(key),
        )
        .await
        .unwrap();
    let requests = std::mem::take(&mut *owner.0.revocations.lock().unwrap());
    for request in requests {
        request.await.unwrap();
    }
    for old in [held, other] {
        assert!(dpop::DeviceKey::load(
            old.record.device_key.as_ref().unwrap(),
            config::DpopMode::Software
        )
        .is_err());
    }
    assert!(dpop::DeviceKey::load(&handle, config::DpopMode::Software).is_ok());
    let requests = server.await.unwrap();
    let revoked: std::collections::BTreeSet<_> = requests[2..]
        .iter()
        .map(|request| {
            assert!(request.target.contains("/v1/auth/logout"));
            request
                .headers
                .iter()
                .find(|(name, _)| name == "authorization")
                .unwrap()
                .1
                .as_str()
        })
        .collect();
    assert_eq!(
        revoked,
        std::collections::BTreeSet::from(["DPoP held-session", "DPoP other-copy-session"])
    );
    let current = owner.state().session.clone().unwrap();
    owner.remove(current).await.unwrap();
}

#[test]
fn a_bearer_logout_keeps_its_session_credential_out_of_logs() {
    let client = reqwest::Client::new();
    let request = super::legacy_logout_request(
        client.post("https://identity.example/api/v1/auth/logout"),
        "legacy-session",
    )
    .unwrap()
    .build()
    .unwrap();
    let credential = request.headers().get("X-BB-Session-Credential").unwrap();
    assert_eq!(credential, "legacy-session");
    assert!(credential.is_sensitive());
}
