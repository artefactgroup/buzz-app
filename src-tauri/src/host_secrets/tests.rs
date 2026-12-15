use super::*;
use buzz_credential_store::Error as StoreError;
use std::collections::HashMap;
use std::sync::Condvar;

pub(crate) const PLUGIN: &str = "example.keys";

/// An in-memory key store whose reads can be held open, as an OS prompt would.
/// An update holds its item's lock throughout, so a delete meanwhile is busy.
#[derive(Default)]
pub(crate) struct FakeKeys {
    items: Mutex<HashMap<String, Vec<u8>>>,
    held: Mutex<bool>,
    released: Condvar,
    waiting: Mutex<usize>,
    updating: Mutex<usize>,
    /// Serializes updates, as the real store's per-account lock does.
    serial: Mutex<()>,
}
impl FakeKeys {
    pub(crate) fn hold(&self, held: bool) {
        *self.held.lock().unwrap() = held;
        self.released.notify_all();
    }
    pub(crate) fn waiting(&self) -> usize {
        *self.waiting.lock().unwrap()
    }
    /// Waits while reads are held.
    fn prompt(&self) {
        let mut held = self.held.lock().unwrap();
        if *held {
            *self.waiting.lock().unwrap() += 1;
            while *held {
                held = self.released.wait(held).unwrap();
            }
            *self.waiting.lock().unwrap() -= 1;
        }
    }
}
impl secret_vault::Keys for FakeKeys {
    fn read(&self, account: &str) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        self.prompt();
        let items = self.items.lock().unwrap();
        items
            .get(account)
            .map(|value| Zeroizing::new(value.clone()))
            .ok_or(StoreError::Absent)
    }
    fn update(&self, account: &str, change: secret_vault::Change<'_>) -> secret_vault::Result<()> {
        *self.updating.lock().unwrap() += 1;
        self.prompt();
        let serial = self.serial.lock().unwrap();
        let saved = self.items.lock().unwrap().get(account).cloned();
        let changed = change(saved.as_deref(), &mut |value| {
            self.items
                .lock()
                .unwrap()
                .insert(account.into(), value.to_vec());
            Ok(())
        });
        drop(serial);
        *self.updating.lock().unwrap() -= 1;
        changed
    }
    fn delete(&self, account: &str) -> Result<(), StoreError> {
        if *self.updating.lock().unwrap() > 0 {
            return Err(StoreError::Busy);
        }
        self.prompt();
        self.items.lock().unwrap().remove(account);
        Ok(())
    }
    fn list(&self, prefix: &str) -> Result<Vec<String>, StoreError> {
        let items = self.items.lock().unwrap();
        Ok(items
            .keys()
            .filter(|a| a.starts_with(prefix))
            .cloned()
            .collect())
    }
    fn capacity(&self) -> Option<usize> {
        None
    }
}

pub(crate) struct Fixture {
    _temp: tempfile::TempDir,
    pub(crate) manager: Manager,
    pub(crate) revision: String,
    pub(crate) identity: IdentityHost,
    pub(crate) viewer: String,
    pub(crate) keys: Arc<FakeKeys>,
    pub(crate) vault: Arc<Vault>,
    pub(crate) home: String,
    pub(crate) plugins: std::path::PathBuf,
    pub(crate) profile: secret_vault::Profile,
    pub(crate) slot: SecretSlot,
    pub(crate) secrets: HostSecrets,
}
fn fixture() -> Fixture {
    fixture_with(Mode::Packaged, DEADLINE)
}
fn fixture_with(mode: Mode, deadline: Duration) -> Fixture {
    fixture_for(
        mode,
        deadline,
        serde_json::json!({"networkOrigins": ["https://api.example.test"], "secrets": [{
            "id": "api", "label": "API key", "origins": ["https://api.example.test"],
            "header": "authorization", "scheme": "Bearer"}]}),
    )
}
/// A temporary profile with plugin [`PLUGIN`] enabled under `host`, its
/// vault on fake keys; the first slot is `api`.
pub(crate) fn fixture_for(mode: Mode, deadline: Duration, host: serde_json::Value) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let plugins = base.join("plugins");
    let mut manager = Manager::open(Some(plugins.clone()), "test", false).unwrap();
    let (home, profile) = manager.credential_context().unwrap();
    let keys = Arc::new(FakeKeys::default());
    let custodian =
        secret_vault::Custodian::new(&base, "identity", secret_vault::Build::Debug).unwrap();
    let custody = custodian.custody().unwrap();
    let vault = Arc::new(Vault::open(home.clone(), custodian, keys.clone(), custody));
    let secrets = HostSecrets::with_deadline(Ok((vault.clone(), profile.clone())), mode, deadline);
    let (retire, prune) = (secrets.clone(), secrets.clone());
    manager.on_retire(move |what| retire.retire(what));
    manager.on_forget(move || prune.prune());
    let source = base.join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
    let manifest = serde_json::json!({
        "id": PLUGIN, "name": "Example keys", "apiVersion": 1, "host": host
    });
    std::fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
        .unwrap();
    let catalog = manager.install(&source).unwrap();
    let revision = catalog
        .plugins
        .iter()
        .find(|p| p.manifest.id == PLUGIN)
        .unwrap()
        .revision
        .clone();
    manager.change("enable", PLUGIN).unwrap();
    let identity = IdentityHost::fixture();
    let viewer = identity.current_viewer().unwrap().unwrap();
    let slot = manager
        .credential_target(PLUGIN, &revision, "api", &viewer)
        .unwrap()
        .slot;
    Fixture {
        slot,
        _temp: temp,
        manager,
        revision,
        identity,
        viewer,
        keys,
        vault,
        home,
        plugins,
        profile,
        secrets,
    }
}
impl Fixture {
    pub(crate) async fn status(&self) -> Result<SlotState, String> {
        self.secrets
            .status(
                self.manager.clone(),
                &self.identity,
                PLUGIN.into(),
                self.revision.clone(),
                "api".into(),
                None,
            )
            .await
    }
    async fn open(&self) -> Result<Opened, String> {
        self.secrets
            .open(
                self.manager.clone(),
                &self.identity,
                PLUGIN.into(),
                self.revision.clone(),
                "api".into(),
                None,
            )
            .await
    }
    /// A new form, verified and showing.
    async fn form(&self) -> (Arc<Session>, Context) {
        let Opened::New(session) = self.open().await.unwrap() else {
            panic!("a form was already open");
        };
        self.secrets.ready(&session, true).unwrap();
        let context = self.context(&session).await.unwrap();
        (session, context)
    }
    async fn context(&self, session: &Session) -> Result<Context, String> {
        self.secrets
            .context(&self.identity, session.label(), true)
            .await
    }
    async fn submit(&self, session: &Session, token: &str, value: &str) -> Result<(), String> {
        self.secrets
            .submit(
                self.manager.clone(),
                &self.identity,
                session.label(),
                true,
                token,
                Zeroizing::new(value.as_bytes().to_vec()),
            )
            .await
    }
    pub(crate) fn saved(&self) -> Option<Vec<u8>> {
        self.vault
            .read(&self.viewer, &self.profile, PLUGIN, &self.slot)
            .ok()
            .map(|value| value.to_vec())
    }
    /// Status, Open or Reset on its own task, as the main view would call it.
    pub(crate) fn status_task(&self) -> tokio::task::JoinHandle<Result<SlotState, String>> {
        let (secrets, manager, identity, revision) = (
            self.secrets.clone(),
            self.manager.clone(),
            self.identity.clone(),
            self.revision.clone(),
        );
        tokio::spawn(async move {
            secrets
                .status(
                    manager,
                    &identity,
                    PLUGIN.into(),
                    revision,
                    "api".into(),
                    None,
                )
                .await
        })
    }
    fn open_task(&self) -> tokio::task::JoinHandle<Result<Opened, String>> {
        let (secrets, manager, identity, revision) = (
            self.secrets.clone(),
            self.manager.clone(),
            self.identity.clone(),
            self.revision.clone(),
        );
        tokio::spawn(async move {
            secrets
                .open(
                    manager,
                    &identity,
                    PLUGIN.into(),
                    revision,
                    "api".into(),
                    None,
                )
                .await
        })
    }
    pub(crate) async fn key_waits(&self, readers: usize) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while self.keys.waiting() < readers {
            assert!(
                tokio::time::Instant::now() < until,
                "a key read never started"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    fn account(&self) -> String {
        secret_vault::account(&self.home, self.vault.custodian().id(), &self.viewer)
    }
    fn has_key(&self) -> bool {
        self.keys
            .items
            .lock()
            .unwrap()
            .contains_key(&self.account())
    }
    /// Blocking workers running.
    pub(crate) fn running(&self) -> usize {
        self.secrets.running()
    }
    /// Credential requests not yet ended, retired ones included.
    pub(crate) fn requests(&self) -> usize {
        self.secrets.0.state().unwrap().requests.len()
    }
    /// The plugin registry's file.
    pub(crate) fn registry(&self) -> std::path::PathBuf {
        dunce::canonicalize(self._temp.path())
            .unwrap()
            .join("plugins/profiles/test/registry.json")
    }
    async fn idle_workers(&self) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while self.running() > 0 {
            assert!(
                tokio::time::Instant::now() < until,
                "a worker never returned"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    pub(crate) async fn idle(&self) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while self.running() > 0 || self.requests() > 0 {
            assert!(
                tokio::time::Instant::now() < until,
                "a worker or request never ended"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_admitted_before_a_reload_never_joins_the_new_page() {
    let f = fixture();
    let (viewer, page) = f.secrets.admit(&f.identity).unwrap();
    // The reload lands after admission read the page, before registration.
    f.secrets.page_load();
    assert_eq!(
        f.secrets
            .register(viewer.clone(), page, PLUGIN)
            .err()
            .as_deref(),
        Some(RETIRED)
    );
    assert_eq!(f.requests(), 0);
    let (_, now) = f.secrets.admit(&f.identity).unwrap();
    assert!(f.secrets.register(viewer, now, PLUGIN).is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_sees_its_retirement_whenever_it_starts_watching() {
    let f = fixture();
    let soon = Duration::from_secs(10);
    let admit = || {
        let (viewer, page) = f.secrets.admit(&f.identity).unwrap();
        f.secrets.register(viewer, page, PLUGIN).unwrap()
    };
    // Retired before anything watched: a later watch still sees it.
    let (live, _waiter) = admit();
    f.secrets.retire(Retire::Plugin(PLUGIN));
    tokio::time::timeout(soon, live.retired()).await.unwrap();
    // A watch already waiting wakes, from every way a request is retired.
    // Each returns the waiter it keeps, so only its own way retires.
    type Retirement = Box<dyn Fn(&Fixture, Waiter) -> Option<Waiter>>;
    let retirements: Vec<(&str, Retirement)> = vec![
        (
            "caller stopped waiting",
            Box::new(|_, waiter| {
                drop(waiter);
                None
            }),
        ),
        (
            "caller timed out",
            Box::new(|_, waiter| {
                assert!(!waiter.settle());
                Some(waiter)
            }),
        ),
        (
            "new main document",
            Box::new(|f, waiter| {
                f.secrets.page_load();
                Some(waiter)
            }),
        ),
    ];
    for (case, retire) in retirements {
        let (live, waiter) = admit();
        // Subscribed here, before the retirement.
        let watching = tokio::spawn(live.retired());
        tokio::task::yield_now().await;
        let _kept = retire(&f, waiter);
        tokio::time::timeout(soon, watching)
            .await
            .expect(case)
            .unwrap();
        drop(live);
    }
    // Another plugin's retirement leaves it running.
    let (live, _waiter) = admit();
    f.secrets.retire(Retire::Plugin("example.other"));
    assert!(!live.ticket.is_retired());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clear_waits_for_the_requests_it_retires_and_no_others() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"value")
        .unwrap();
    let (viewer, page) = f.secrets.admit(&f.identity).unwrap();
    let unrelated = f
        .secrets
        .register(viewer.clone(), page, "example.other")
        .unwrap();
    let (live, _waiter) = f.secrets.register(viewer, page, PLUGIN).unwrap();
    assert!(!f.secrets.retiring(PLUGIN).unwrap() && !f.secrets.retiring("example.other").unwrap());
    // Every worker is stuck, so a Clear that didn't wait would be Busy at once.
    f.keys.hold(true);
    let stuck: Vec<_> = (0..WORKERS).map(|_| f.status_task()).collect();
    f.key_waits(WORKERS).await;
    let clear = {
        let (secrets, manager, identity, revision) = (
            f.secrets.clone(),
            f.manager.clone(),
            f.identity.clone(),
            f.revision.clone(),
        );
        tokio::spawn(async move {
            secrets
                .clear(manager, &identity, PLUGIN.into(), revision, "api".into())
                .await
        })
    };
    // Clear retired this plugin's request, and waits for it before clearing.
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while !live.ticket.is_retired() {
        assert!(tokio::time::Instant::now() < until, "never retired");
        tokio::task::yield_now().await;
    }
    assert!(f.secrets.retiring(PLUGIN).unwrap());
    f.keys.hold(false);
    for status in stuck {
        assert!(status.await.unwrap().is_ok());
    }
    f.idle_workers().await;
    drop(live);
    assert!(!f.secrets.retiring(PLUGIN).unwrap());
    clear.await.unwrap().unwrap();
    assert!(f.saved().is_none());
    // The unrelated request was never retired or waited for.
    assert!(!unrelated.0.ticket.is_retired());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_current_forms_own_document_can_save_and_only_once() {
    let f = fixture();
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    let (session, context) = f.form().await;
    assert!(!context.replace);
    assert_eq!(
        (
            context.id.as_str(),
            context.plugin.as_str(),
            context.slot.id.as_str()
        ),
        (PLUGIN, "Example keys", "api")
    );
    // Opening the same form again shows it; nothing else may open meanwhile.
    assert!(matches!(f.open().await, Ok(Opened::Existing(label)) if label == session.label()));
    // Another webview, or this one on another document, gets nothing.
    let token = context.token.clone();
    for (label, document) in [
        ("main", true),
        ("secret-entry-other", true),
        (session.label(), false),
    ] {
        assert!(f
            .secrets
            .context(&f.identity, label, document)
            .await
            .is_err());
        let submit = f.secrets.submit(
            f.manager.clone(),
            &f.identity,
            label,
            document,
            &token,
            Zeroizing::new("first".into()),
        );
        assert!(submit.await.is_err());
        assert!(f
            .secrets
            .cancel(&f.identity, label, document, Some(&token))
            .is_err());
    }
    assert!(f
        .submit(&session, "0".repeat(64).as_str(), "first")
        .await
        .is_err());
    // A rejected value leaves the form open to correct it.
    assert_eq!(
        f.submit(&session, &token, "has space").await,
        Err(VALUE.into())
    );
    assert_eq!(f.saved(), None);
    f.submit(&session, &token, "first").await.unwrap();
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));
    assert_eq!(f.status().await, Ok(SlotState::Saved));
    assert!(f.submit(&session, &token, "again").await.is_err());
    assert!(f
        .secrets
        .cancel(&f.identity, session.label(), true, Some(&token))
        .is_err());

    // Replace, then Cancel: the saved value stays.
    let (next, context) = f.form().await;
    assert!(context.replace);
    assert_ne!(next.label(), session.label());
    assert_ne!(context.token, token);
    f.secrets
        .cancel(&f.identity, next.label(), true, Some(&context.token))
        .unwrap();
    assert!(f.submit(&next, &context.token, "second").await.is_err());
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));
    let (next, context) = f.form().await;
    f.submit(&next, &context.token, "second").await.unwrap();
    assert_eq!(f.saved().as_deref(), Some(&b"second"[..]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_form_retired_while_the_key_store_waits_never_saves() {
    let f = fixture_with(Mode::Packaged, Duration::from_millis(300));
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, context) = f.form().await;
    f.keys.hold(true);
    // The caller stops waiting; the worker keeps its place and its locks.
    assert_eq!(
        f.submit(&session, &context.token, "new").await,
        Err(LATE.into())
    );
    assert_eq!(f.keys.waiting(), 1);
    assert_eq!(f.secrets.running(), 1);
    assert!(f.context(&session).await.is_err());
    // The key store is still held, so a new form can't start yet, and a
    // sign-out can't remove the item out from under the worker.
    assert!(f.open().await.is_err());
    let retire = || {
        f.vault
            .custodian()
            .retire_owner(f.keys.as_ref(), &f.home, &f.viewer)
    };
    assert_eq!(retire(), Err(secret_vault::Error::Store(StoreError::Busy)));
    f.keys.hold(false);
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    retire().unwrap();
    assert!(!f.has_key());

    // A new main document, mid-save, wins the same way.
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, context) = f.form().await;
    f.keys.hold(true);
    let saving = {
        let (secrets, manager, identity) =
            (f.secrets.clone(), f.manager.clone(), f.identity.clone());
        let (label, token) = (session.label().to_owned(), context.token.clone());
        tokio::spawn(async move {
            secrets
                .submit(
                    manager,
                    &identity,
                    &label,
                    true,
                    &token,
                    Zeroizing::new("new".into()),
                )
                .await
        })
    };
    while f.keys.waiting() == 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f.secrets.page_load();
    f.keys.hold(false);
    assert!(saving.await.unwrap().is_err());
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    assert_eq!(f.status().await, Ok(SlotState::Saved));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn management_documents_identity_and_quitting_each_retire_the_form() {
    let f = fixture();
    let retired = |session: Arc<Session>, token: String| {
        let f = &f;
        async move {
            assert!(f.context(&session).await.is_err());
            assert!(f.submit(&session, &token, "late").await.is_err());
            assert_eq!(f.saved(), None);
        }
    };
    // Plugin management, through the manager's own route. It drops what it
    // forgot from the key store, so the older file put back finds nothing.
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"sk-test-DUMMY")
        .unwrap();
    let incarnations = f.plugins.join("profiles/test/credential-incarnations.json");
    let older = std::fs::read(&incarnations).unwrap();
    let (session, context) = f.form().await;
    f.manager.change("disable", PLUGIN).unwrap();
    f.secrets.drain().await;
    std::fs::write(&incarnations, older).unwrap();
    retired(session, context.token).await;
    f.manager.change("enable", PLUGIN).unwrap();
    // The main document reloads.
    let (session, context) = f.form().await;
    f.secrets.page_load();
    retired(session, context.token).await;
    // The form's own document loads a second time, or its window closes.
    let (session, context) = f.form().await;
    f.secrets.entry_load(session.label());
    f.context(&session).await.unwrap();
    f.secrets.entry_load(session.label());
    retired(session, context.token).await;
    let (session, context) = f.form().await;
    f.secrets.entry_closed(&f.identity, session.label());
    retired(session, context.token).await;
    // A sign-out attempt holds new work off only while it runs.
    let (session, context) = f.form().await;
    let paused = f.secrets.pause().await;
    retired(session, context.token).await;
    assert_eq!(f.status().await, Err(STOPPED.into()));
    assert!(f.open().await.is_err());
    drop(paused);
    // Signed out: the identity is closed.
    let (session, context) = f.form().await;
    f.identity.close();
    retired(session, context.token).await;
    assert!(f.open().await.is_err());
    // Quitting.
    let f = fixture();
    let (session, context) = f.form().await;
    f.secrets.stop();
    assert!(f.context(&session).await.is_err());
    assert!(f.submit(&session, &context.token, "late").await.is_err());
    assert!(f.open().await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forms_open_only_where_their_webview_is_verified_private() {
    for mode in [Mode::DevServer, Mode::Automated] {
        let f = fixture_with(mode, DEADLINE);
        assert!(f.open().await.is_err());
        // Nothing was reserved: no form, no credential work.
        assert_eq!(f.secrets.running(), 0);
        assert!(f.secrets.0.state().unwrap().current.is_none());
    }
    let f = fixture();
    let context_task = |session: &Session| {
        let (secrets, identity, label) = (
            f.secrets.clone(),
            f.identity.clone(),
            session.label().to_owned(),
        );
        tokio::spawn(async move { secrets.context(&identity, &label, true).await })
    };
    let Opened::New(session) = f.open().await.unwrap() else {
        panic!("a form was already open");
    };
    // Not yet verified, it has nothing to show, so asking again can't focus it.
    assert_eq!(f.open().await.err(), Some(FORM_OPEN.into()));
    // The document asks before the webview is verified, then it can't be.
    let waiting = context_task(&session);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(f.secrets.ready(&session, false).is_err());
    assert!(waiting.await.unwrap().is_err());
    // Nothing is left behind; the next form opens. Every document waiting
    // for its verification hears it, whenever it began to wait.
    let Opened::New(session) = f.open().await.unwrap() else {
        panic!("a form was already open");
    };
    let early = context_task(&session);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let late = context_task(&session);
    f.secrets.ready(&session, true).unwrap();
    for waiting in [early, late] {
        assert!(!waiting.await.unwrap().unwrap().replace);
    }
    assert!(matches!(f.open().await, Ok(Opened::Existing(label)) if label == session.label()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stuck_workers_are_bounded_and_every_one_is_reclaimed() {
    let f = fixture();
    for round in 0..256 {
        let (session, context) = f.form().await;
        if round % 2 == 0 {
            f.secrets
                .cancel(&f.identity, session.label(), true, Some(&context.token))
                .unwrap();
        } else {
            f.submit(&session, &context.token, &format!("value-{round}"))
                .await
                .unwrap();
        }
    }
    assert_eq!(f.saved().as_deref(), Some(&b"value-255"[..]));
    f.keys.hold(true);
    let mut stuck = Vec::new();
    for worker in 0..WORKERS {
        stuck.push(f.status_task());
        f.key_waits(worker + 1).await;
    }
    assert_eq!(f.secrets.running(), WORKERS);
    assert_eq!(f.status().await, Err(BUSY.into()));
    f.keys.hold(false);
    for status in stuck {
        assert_eq!(status.await.unwrap(), Ok(SlotState::Saved));
    }
    f.idle().await;
    assert_eq!(f.status().await, Ok(SlotState::Saved));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clear_and_reset_remove_only_what_they_name() {
    let f = fixture();
    let other = "b".repeat(64);
    let slot = f.slot.clone();
    f.vault
        .save(&other, &f.profile, PLUGIN, &slot, b"theirs")
        .unwrap();
    let (session, context) = f.form().await;
    f.submit(&session, &context.token, "mine").await.unwrap();
    // Clear retires an open form for the plugin before it removes the value.
    let (open, context) = f.form().await;
    f.secrets
        .clear(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
        )
        .await
        .unwrap();
    assert!(f.submit(&open, &context.token, "late").await.is_err());
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    let (session, context) = f.form().await;
    f.submit(&session, &context.token, "mine").await.unwrap();
    f.secrets.reset(&f.identity, &f.viewer).await.unwrap();
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    assert!(!f.has_key());
    // A malformed item: Reset, not Set.
    let (session, context) = f.form().await;
    f.submit(&session, &context.token, "mine").await.unwrap();
    f.keys
        .items
        .lock()
        .unwrap()
        .insert(f.account(), b"not an item".to_vec());
    assert_eq!(f.status().await, Ok(SlotState::Unreadable));
    assert_eq!(f.open().await.err(), Some(UNREADABLE.into()));
    f.secrets.reset(&f.identity, &f.viewer).await.unwrap();
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    f.form().await;
    assert_eq!(
        f.vault
            .read(&other, &f.profile, PLUGIN, &slot)
            .unwrap()
            .as_slice(),
        b"theirs"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_buzz_cancels_a_form_still_being_opened() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    f.keys.hold(true);
    let first = f.open_task();
    f.key_waits(1).await;
    // Main closes or hides while the form's status is still being read.
    f.secrets.retire(Retire::All);
    // A form opened after that one isn't erased when the old one gives up.
    let second = f.open_task();
    f.key_waits(2).await;
    f.keys.hold(false);
    assert_eq!(first.await.unwrap().err(), Some(GONE.into()));
    let Ok(Opened::New(session)) = second.await.unwrap() else {
        panic!("the newer form didn't open");
    };
    assert!(f.secrets.0.state().unwrap().current.is_some());
    f.secrets.ready(&session, true).unwrap();
    let context = f.context(&session).await.unwrap();
    f.submit(&session, &context.token, "new").await.unwrap();
    assert_eq!(f.saved().as_deref(), Some(&b"new"[..]));
    // A management change for the plugin cancels an opening the same way.
    f.keys.hold(true);
    let opening = f.open_task();
    f.key_waits(1).await;
    f.secrets.retire(Retire::Plugin(PLUGIN));
    f.keys.hold(false);
    assert_eq!(opening.await.unwrap().err(), Some(GONE.into()));
    assert!(f.secrets.0.state().unwrap().current.is_none());
    assert!(f.secrets.0.state().unwrap().opening.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn status_read_across_a_management_or_identity_change_isnt_current() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    // Another copy of Buzz replaces the plugin registry, even with the same
    // bytes, while the vault is being read.
    f.keys.hold(true);
    let status = f.status_task();
    f.key_waits(1).await;
    let registry = f.manager.storage_root().join("registry.json");
    let copy = registry.with_extension("json.copy");
    std::fs::copy(&registry, &copy).unwrap();
    std::fs::rename(&copy, &registry).unwrap();
    f.keys.hold(false);
    assert!(status.await.unwrap().is_err());
    assert_eq!(f.status().await, Ok(SlotState::Saved));
    // The identity signs out while the vault is being read.
    f.keys.hold(true);
    let status = f.status_task();
    f.key_waits(1).await;
    f.identity.close();
    f.keys.hold(false);
    assert_eq!(status.await.unwrap(), Err(GONE.into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reset_retired_before_it_deletes_deletes_nothing() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, _) = f.form().await;
    // Running credential work holds Reset back; the main document reloads
    // before Reset reaches the key.
    f.keys.hold(true);
    let reading = f.status_task();
    f.key_waits(1).await;
    let reset = {
        let (secrets, identity, viewer) = (f.secrets.clone(), f.identity.clone(), f.viewer.clone());
        tokio::spawn(async move { secrets.reset(&identity, &viewer).await })
    };
    while session.phase().unwrap().phase != Phase::Retired {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f.secrets.page_load();
    f.keys.hold(false);
    assert_eq!(reset.await.unwrap(), Err(RELOADED.into()));
    let _ = reading.await;
    assert!(f.has_key());
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
}

type Answer = tokio::sync::oneshot::Receiver<Result<EntryOutcome, String>>;

/// Holds a blocking step at a test hook until released.
#[derive(Default)]
pub(crate) struct Hold {
    held: Mutex<(bool, bool)>,
    changed: Condvar,
}
type Hook = Mutex<Option<Arc<dyn Fn() + Send + Sync>>>;
impl Hold {
    /// Right after a worker changed the vault.
    fn after_commit(f: &Fixture) -> Arc<Self> {
        Self::install(&f.secrets.0.after_commit)
    }
    /// Once a request's answer is chosen, before its registry hold is let
    /// go. It blocks the request's own task, and so one runtime worker.
    pub(crate) fn answer_chosen(f: &Fixture) -> Arc<Self> {
        Self::install(&f.secrets.0.answer_chosen)
    }
    fn install(hook: &Hook) -> Arc<Self> {
        let gate = Arc::new(Self::default());
        let hold = gate.clone();
        *hook.lock().unwrap() = Some(Arc::new(move || {
            let mut held = hold.held.lock().unwrap();
            held.0 = true;
            hold.changed.notify_all();
            while !held.1 {
                held = hold.changed.wait(held).unwrap();
            }
        }));
        gate
    }
    pub(crate) async fn reached(&self) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while !self.held.lock().unwrap().0 {
            assert!(
                tokio::time::Instant::now() < until,
                "the hook wasn't reached"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    pub(crate) fn release(&self) {
        self.held.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

/// Every status invalidation the main window would receive.
fn invalidations(f: &Fixture) -> Arc<Mutex<Vec<Invalidated>>> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    f.secrets
        .on_invalidate(move |slot| record.lock().unwrap().push(slot));
    seen
}

impl Fixture {
    /// A form opened for an answer, verified and showing.
    async fn request(&self) -> (Arc<Session>, Context, Answer) {
        let (done, answer) = tokio::sync::oneshot::channel();
        let opened = self
            .secrets
            .open(
                self.manager.clone(),
                &self.identity,
                PLUGIN.into(),
                self.revision.clone(),
                "api".into(),
                Some(done),
            )
            .await
            .unwrap();
        let Opened::New(session) = opened else {
            panic!("a form was already open");
        };
        self.secrets.ready(&session, true).unwrap();
        let context = self.context(&session).await.unwrap();
        (session, context, answer)
    }
    fn submit_task(
        &self,
        session: &Session,
        token: &str,
        value: &str,
    ) -> tokio::task::JoinHandle<Result<(), String>> {
        let (secrets, manager, identity) = (
            self.secrets.clone(),
            self.manager.clone(),
            self.identity.clone(),
        );
        let (label, token, value) = (
            session.label().to_owned(),
            token.to_owned(),
            value.to_owned(),
        );
        tokio::spawn(async move {
            secrets
                .submit(
                    manager,
                    &identity,
                    &label,
                    true,
                    &token,
                    Zeroizing::new(value.into_bytes()),
                )
                .await
        })
    }
    fn slot_invalidated(&self) -> Invalidated {
        Invalidated::Slot {
            viewer: self.viewer.clone(),
            id: PLUGIN.into(),
            revision: self.revision.clone(),
            slot: "api".into(),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_form_answers_its_opener_saved_or_cancelled_once() {
    let f = fixture();
    // A refused value leaves the opener waiting for a correction.
    let (session, context, mut answer) = f.request().await;
    assert_eq!(
        f.submit(&session, &context.token, "has space").await,
        Err(VALUE.into())
    );
    // A pasted value too long to save is refused whole, never shortened.
    assert_eq!(
        f.submit(&session, &context.token, &"k".repeat(513)).await,
        Err(VALUE.into())
    );
    assert!(answer.try_recv().is_err());
    // Asking again for the same form neither answers nor joins it.
    let (again, mut never) = tokio::sync::oneshot::channel();
    let opened = f
        .secrets
        .open(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
            Some(again),
        )
        .await;
    assert!(matches!(opened, Ok(Opened::Existing(label)) if label == session.label()));
    assert!(matches!(
        never.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Closed)
    ));
    f.submit(&session, &context.token, "first").await.unwrap();
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Saved));
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));
    assert!(f.secrets.0.state().unwrap().current.is_none());

    // Cancel and the window's own close both cancel; the saved value stays.
    let (session, context, answer) = f.request().await;
    assert!(context.replace);
    f.secrets
        .cancel(&f.identity, session.label(), true, Some(&context.token))
        .unwrap();
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Cancelled));
    let (session, _, answer) = f.request().await;
    f.secrets.entry_closed(&f.identity, session.label());
    f.secrets.entry_closed(&f.identity, session.label());
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Cancelled));
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));

    // A form whose context never loaded can still be closed by its own
    // document, without a token; another document can't.
    let (done, answer) = tokio::sync::oneshot::channel();
    let Ok(Opened::New(session)) = f
        .secrets
        .open(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
            Some(done),
        )
        .await
    else {
        panic!("no new form");
    };
    f.secrets.ready(&session, true).unwrap();
    assert!(f
        .secrets
        .cancel(&f.identity, session.label(), false, None)
        .is_err());
    f.secrets
        .cancel(&f.identity, session.label(), true, None)
        .unwrap();
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Cancelled));

    // Management, or a second document in the form, refuses it instead.
    let (_, _, answer) = f.request().await;
    f.manager.change("disable", PLUGIN).unwrap();
    assert_eq!(answer.await.unwrap(), Err(CHANGED.into()));
    f.manager.change("enable", PLUGIN).unwrap();
    let (session, _, answer) = f.request().await;
    f.secrets.entry_load(session.label());
    f.secrets.entry_load(session.label());
    assert_eq!(answer.await.unwrap(), Err(GONE.into()));
    // A webview that can't be verified private refuses before it shows.
    let (done, answer) = tokio::sync::oneshot::channel();
    let Ok(Opened::New(session)) = f
        .secrets
        .open(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
            Some(done),
        )
        .await
    else {
        panic!("no new form");
    };
    assert!(f.secrets.ready(&session, false).is_err());
    assert!(answer.await.unwrap().is_err());

    // A Cancel that captured its form after management or a failure took it,
    // but before that refused it, leaves the refusal as the answer.
    let (session, _, mut answer) = f.request().await;
    f.secrets.forget(&session);
    f.secrets.close_by_user(&session, &f.identity);
    assert!(answer.try_recv().is_err());
    session.retire(CHANGED);
    assert_eq!(answer.await.unwrap(), Err(CHANGED.into()));
    // Quitting that hasn't taken the form yet refuses a Cancel, too.
    let (session, _, answer) = f.request().await;
    f.secrets.0.state().unwrap().stopped = true;
    f.secrets.close_by_user(&session, &f.identity);
    assert_eq!(answer.await.unwrap(), Err(CHANGED.into()));
    assert!(f.secrets.0.state().unwrap().current.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_a_committed_form_waits_for_its_save_and_management_can_still_refuse_it() {
    for retire in [false, true] {
        let f = fixture();
        let gate = Hold::after_commit(&f);
        let (session, context, mut answer) = f.request().await;
        let saving = f.submit_task(&session, &context.token, "new");
        gate.reached().await;
        // The rename won: closing the view can't cancel it, and nothing
        // else opens while it finishes.
        f.secrets.entry_closed(&f.identity, session.label());
        f.secrets
            .cancel(&f.identity, session.label(), true, Some(&context.token))
            .unwrap();
        assert!(answer.try_recv().is_err());
        assert!(f.secrets.0.state().unwrap().current.is_some());
        assert_eq!(f.open().await.err(), Some(FORM_OPEN.into()));
        if retire {
            f.secrets.page_load();
            assert_eq!(answer.try_recv(), Ok(Err(CHANGED.into())));
        }
        gate.release();
        let saved = saving.await.unwrap();
        if retire {
            // Written, never undone, but not reported saved.
            assert_eq!(saved, Err(CHANGED.into()));
        } else {
            assert_eq!(saved, Ok(()));
            assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Saved));
        }
        assert_eq!(f.saved().as_deref(), Some(&b"new"[..]));
        f.idle().await;
        assert!(f.secrets.0.state().unwrap().current.is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancel_before_the_rename_wins_and_a_late_save_is_unknown_not_cancelled() {
    let f = fixture_with(Mode::Packaged, Duration::from_millis(300));
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    // Cancel while the save waits on the key store: the save never lands.
    let (session, context, answer) = f.request().await;
    f.keys.hold(true);
    let saving = f.submit_task(&session, &context.token, "new");
    f.key_waits(1).await;
    f.secrets
        .cancel(&f.identity, session.label(), true, Some(&context.token))
        .unwrap();
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Cancelled));
    f.keys.hold(false);
    assert!(saving.await.unwrap().is_err());
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));

    // Past the deadline the answer is unknown; the worker keeps its place.
    let (session, context, answer) = f.request().await;
    f.keys.hold(true);
    let saving = f.submit_task(&session, &context.token, "new");
    assert_eq!(answer.await.unwrap(), Err(LATE.into()));
    assert_eq!(saving.await.unwrap(), Err(LATE.into()));
    assert_eq!(f.secrets.running(), 1);
    f.keys.hold(false);
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dropping_the_wait_retires_only_its_own_form() {
    let f = fixture();
    // Dropped while its webview is still being checked, as on Windows: that
    // form is retired and its hidden view closed, so another can open.
    let (done, answer) = tokio::sync::oneshot::channel();
    let Ok(Opened::New(session)) = f
        .secrets
        .open(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
            Some(done),
        )
        .await
    else {
        panic!("no new form");
    };
    let closed = Arc::new(AtomicBool::new(false));
    let (reached, checking) = tokio::sync::oneshot::channel();
    let (_check, checked) = tokio::sync::oneshot::channel::<bool>();
    let (secrets, showing, view) = (f.secrets.clone(), session.clone(), closed.clone());
    let request = tokio::spawn(async move {
        let shown = async {
            secrets.on_close(&showing, move || view.store(true, Ordering::SeqCst));
            let _ = reached.send(());
            let private = checked.await.unwrap_or(false);
            secrets.ready(&showing, private)
        };
        secrets.answer(&showing, shown, answer).await
    });
    checking.await.unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert_eq!(session.phase().unwrap().phase, Phase::Retired);
    assert!(closed.load(Ordering::SeqCst));
    assert!(f.secrets.0.state().unwrap().current.is_none());

    // Dropped while waiting for its answer, likewise.
    let (session, _, answer) = f.request().await;
    {
        let waiting = f.secrets.answer(&session, async { Ok(()) }, answer);
        tokio::pin!(waiting);
        let polled = tokio::time::timeout(Duration::from_millis(20), &mut waiting).await;
        assert!(polled.is_err());
    }
    assert_eq!(session.phase().unwrap().phase, Phase::Retired);
    assert!(f.secrets.0.state().unwrap().current.is_none());
    // The next form is someone else's: an old form's late drop leaves it.
    let (next, _, answer) = f.request().await;
    f.secrets.fail(&session, GONE);
    assert!(f.context(&next).await.is_ok());
    drop(answer);
    // A lost sender is an error, never a cancellation.
    let (done, answer) = tokio::sync::oneshot::channel();
    drop(done);
    assert_eq!(
        f.secrets.answer(&next, async { Ok(()) }, answer).await,
        Err(FAILED.into())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_form_ending_and_late_publication_asks_the_main_view_to_read_again() {
    let f = fixture();
    let seen = invalidations(&f);
    let take = || std::mem::take(&mut *seen.lock().unwrap());
    let one = f.slot_invalidated();
    // A save notices once, when its worker has really published.
    let (session, context, _answer) = f.request().await;
    f.submit(&session, &context.token, "first").await.unwrap();
    assert_eq!(take(), vec![one.clone()]);
    // Cancel, a closed window and management each notice once.
    let (session, context, _answer) = f.request().await;
    f.secrets
        .cancel(&f.identity, session.label(), true, Some(&context.token))
        .unwrap();
    assert_eq!(take(), vec![one.clone()]);
    let (session, _, _answer) = f.request().await;
    f.secrets.entry_closed(&f.identity, session.label());
    assert_eq!(take(), vec![one.clone()]);
    let (_, _, _answer) = f.request().await;
    f.secrets.retire(Retire::All);
    assert_eq!(take(), vec![one.clone()]);
    // A status read, or asking again for the open form, notices nothing.
    let (session, context, _answer) = f.request().await;
    f.status().await.unwrap();
    assert!(matches!(f.open().await, Ok(Opened::Existing(_))));
    assert_eq!(take(), vec![]);

    // The form is retired after its rename but before the save ends: its
    // answer goes out at once, and the save's real end notices again, after
    // the value is in place.
    let gate = Hold::after_commit(&f);
    let saving = f.submit_task(&session, &context.token, "second");
    gate.reached().await;
    f.secrets.page_load();
    assert_eq!(take(), vec![one.clone()]);
    gate.release();
    assert_eq!(saving.await.unwrap(), Err(CHANGED.into()));
    // Duplicates are harmless; what matters is a notice after publication.
    assert!(take().contains(&one));
    assert_eq!(f.saved().as_deref(), Some(&b"second"[..]));
    *f.secrets.0.after_commit.lock().unwrap() = None;

    // A save the caller stopped waiting for notices when it really ends.
    let f = fixture_with(Mode::Packaged, Duration::from_millis(300));
    let seen = invalidations(&f);
    let (session, context, answer) = f.request().await;
    f.keys.hold(true);
    let saving = f.submit_task(&session, &context.token, "late");
    assert_eq!(answer.await.unwrap(), Err(LATE.into()));
    assert_eq!(saving.await.unwrap(), Err(LATE.into()));
    assert_eq!(seen.lock().unwrap().len(), 1);
    f.keys.hold(false);
    f.idle().await;
    assert_eq!(seen.lock().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clear_and_reset_ask_the_main_view_to_read_again_when_they_really_end() {
    let f = fixture_with(Mode::Packaged, Duration::from_millis(300));
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let seen = invalidations(&f);
    let take = || std::mem::take(&mut *seen.lock().unwrap());
    let clear = || {
        f.secrets.clear(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
        )
    };
    // Its caller stops waiting first, so nothing says so yet; its worker
    // says so once it really ends.
    let gate = Hold::after_commit(&f);
    assert_eq!(clear().await, Err(LATE.into()));
    gate.reached().await;
    assert_eq!(take(), vec![]);
    gate.release();
    f.idle().await;
    assert_eq!(take(), vec![f.slot_invalidated()]);
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    // Clearing an already-absent row changes nothing in the vault, but a
    // view that still shows it Saved must hear that it is gone.
    assert_eq!(clear().await, Ok(()));
    assert_eq!(take(), vec![f.slot_invalidated()]);
    // A Reset says so for every slot of its identity, not one slot.
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let gate = Hold::after_commit(&f);
    assert_eq!(
        f.secrets.reset(&f.identity, &f.viewer).await,
        Err(LATE.into())
    );
    gate.reached().await;
    assert_eq!(take(), vec![]);
    gate.release();
    f.idle().await;
    assert_eq!(
        take(),
        vec![Invalidated::Viewer {
            viewer: f.viewer.clone()
        }]
    );
    assert!(!f.has_key());
    // Even an empty home may still show stale rows in another view.
    let empty = fixture();
    let notices = invalidations(&empty);
    empty
        .secrets
        .reset(&empty.identity, &empty.viewer)
        .await
        .unwrap();
    assert_eq!(
        *notices.lock().unwrap(),
        vec![Invalidated::Viewer {
            viewer: empty.viewer.clone()
        }]
    );
    // Refused before it starts, nothing changed and nothing is said.
    f.secrets.0.state().unwrap().paused += 1;
    assert_eq!(clear().await, Err(STOPPED.into()));
    assert_eq!(take(), vec![]);
    // The main view reads these by their `scope` tag.
    assert_eq!(
        serde_json::to_value(f.slot_invalidated()).unwrap(),
        serde_json::json!({
            "scope": "slot",
            "viewer": f.viewer,
            "id": PLUGIN,
            "revision": f.revision,
            "slot": "api",
        })
    );
    assert_eq!(
        serde_json::to_value(Invalidated::Viewer {
            viewer: f.viewer.clone()
        })
        .unwrap(),
        serde_json::json!({"scope": "viewer", "viewer": f.viewer})
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_save_checks_the_form_afresh_and_holds_to_that_until_it_saves() {
    let f = fixture();
    // Another copy of Buzz, which retires none of this copy's forms.
    let other = Manager::open(Some(f.plugins.clone()), "test", false).unwrap();
    let registry = f.manager.storage_root().join("registry.json");
    let rewrite = || {
        let copy = registry.with_extension("json.copy");
        std::fs::copy(&registry, &copy).unwrap();
        std::fs::rename(&copy, &registry).unwrap();
    };
    let (session, context, mut answer) = f.request().await;
    // While the form sits open: the registry is rewritten, the plugin is
    // turned off and on again elsewhere, and another row is saved. With no
    // credential saved for it, turning it off erased nothing.
    rewrite();
    other.change("disable", PLUGIN).unwrap();
    other.change("enable", PLUGIN).unwrap();
    let elsewhere = secret_vault::Profile::new(
        &f.plugins,
        "other",
        &f.plugins.join("profiles").join("other"),
    )
    .unwrap();
    f.vault
        .save(&f.viewer, &elsewhere, PLUGIN, &f.slot, b"elsewhere")
        .unwrap();
    // Another copy of Buzz holds the registry lock past the form's short wait.
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(f.manager.storage_root().join("registry.lock"))
        .unwrap();
    #[allow(clippy::incompatible_msrv)] // `File` locking, as in the manager.
    lock.lock().unwrap();
    assert_eq!(
        f.submit(&session, &context.token, "new").await,
        Err(String::from(Stale::Busy))
    );
    assert_eq!(f.saved(), None);
    assert!(answer.try_recv().is_err());
    #[allow(clippy::incompatible_msrv)]
    lock.unlock().unwrap();
    // A new Save of the unchanged plugin is authorized afresh.
    f.submit(&session, &context.token, "new").await.unwrap();
    assert_eq!(answer.await.unwrap(), Ok(EntryOutcome::Saved));
    assert_eq!(f.saved().as_deref(), Some(&b"new"[..]));

    // A change during the save refuses it, even back to the same bytes.
    let (session, context, answer) = f.request().await;
    f.keys.hold(true);
    let saving = f.submit_task(&session, &context.token, "during");
    f.key_waits(1).await;
    rewrite();
    f.keys.hold(false);
    assert!(saving.await.unwrap().is_err());
    assert!(answer.await.unwrap().is_err());
    // So does this slot's credential being replaced while the form is open.
    let (session, context, answer) = f.request().await;
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"replaced")
        .unwrap();
    assert_eq!(
        f.submit(&session, &context.token, "late").await,
        Err(secret_vault::Error::Changed.to_string())
    );
    assert!(answer.await.unwrap().is_err());
    // And the plugin being off when Save is pressed.
    let (session, context, answer) = f.request().await;
    other.change("disable", PLUGIN).unwrap();
    assert!(f.submit(&session, &context.token, "late").await.is_err());
    assert!(answer.await.unwrap().is_err());
    other.change("enable", PLUGIN).unwrap();
    assert!(f.submit(&session, &context.token, "late").await.is_err());
    // Turning it off erased the saved one; nothing took its place.
    assert_eq!(f.saved(), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_poisoned_custody_lock_refuses_everything_after_it() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, context, done) = f.request().await;
    let waiting = {
        let (secrets, session) = (f.secrets.clone(), session.clone());
        tokio::spawn(async move { secrets.answer(&session, async { Ok(()) }, done).await })
    };
    // A panic while the form's gate is held poisons it, and with it the
    // answer its opener is owed.
    let poisoned = session.clone();
    let _ = std::thread::spawn(move || {
        let _gate = poisoned.phase.lock().unwrap();
        panic!("poison the form's gate");
    })
    .join();
    assert_eq!(
        f.submit(&session, &context.token, "new").await,
        Err(FAULTED.into())
    );
    // Its opener hears that the outcome is unknown, not that it was cancelled.
    assert_eq!(waiting.await.unwrap(), Err(FAULTED.into()));
    // Nothing else runs in this process, and nothing guesses at its state.
    f.secrets.retire(Retire::All);
    f.secrets.entry_closed(&f.identity, session.label());
    assert_eq!(f.status().await, Err(FAULTED.into()));
    assert_eq!(f.open().await.err(), Some(FAULTED.into()));
    assert_eq!(
        f.secrets.reset(&f.identity, &f.viewer).await,
        Err(FAULTED.into())
    );
    drop(f.secrets.pause().await);
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    assert!(f.has_key());
}

#[test]
fn a_value_arrives_only_as_raw_bytes_beside_its_token() {
    use tauri::ipc::InvokeBody;
    let token = "a1".repeat(32);
    let headers = |token: &str| {
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert(TOKEN_HEADER, token.parse().unwrap());
        headers
    };
    let raw = |value: &[u8]| InvokeBody::Raw(value.to_vec());
    let valid = b"sk-test-DUMMY-16";
    let submit = |body: &InvokeBody, headers: &tauri::http::HeaderMap| {
        submitted(body, headers).map(|(token, value)| (token.to_owned(), value.to_vec()))
    };
    assert_eq!(
        submit(&raw(valid), &headers(&token)),
        Ok((token.clone(), valid.to_vec()))
    );
    assert_eq!(
        submit(&raw(&[b'k'; 512]), &headers(&token)).map(|(_, value)| value.len()),
        Ok(512)
    );
    // JSON is refused, even with a valid value in it.
    let json = InvokeBody::Json(serde_json::json!({"token": token, "value": "sk-test-DUMMY-16"}));
    assert_eq!(submit(&json, &headers(&token)), Err(RAW.into()));
    // An invalid value is refused whole, never shortened. A short one could
    // be found by guessing.
    for value in [
        &b""[..],
        b"sk-test-DUMMY-1",
        b"has space in the value",
        "ключ-ключ-ключ-ключ".as_bytes(),
        &[b'k'; 513],
    ] {
        assert_eq!(submit(&raw(value), &headers(&token)), Err(VALUE.into()));
    }
    for bad in ["", "short", &"g".repeat(64), &"a".repeat(65)] {
        assert_eq!(submit(&raw(valid), &headers(bad)), Err(GONE.into()));
    }
    assert_eq!(
        submit(&raw(valid), &tauri::http::HeaderMap::new()),
        Err(GONE.into())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_status_read_or_reset_for_another_identity_is_refused() {
    let f = fixture();
    let status = |expected: String| {
        f.secrets.status(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
            Some(expected),
        )
    };
    assert_eq!(status(f.viewer.clone()).await, Ok(SlotState::Missing));
    assert_eq!(status("b".repeat(64)).await, Err(GONE_IDENTITY.into()));
    // A Reset asked for by a view of another identity deletes nothing.
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    assert_eq!(
        f.secrets.reset(&f.identity, &"b".repeat(64)).await,
        Err(GONE_IDENTITY.into())
    );
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    assert_eq!(f.secrets.running(), 0);
}

#[test]
fn only_the_built_entry_document_is_the_entry() {
    let local = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    let url = |path: &str| url::Url::parse(&format!("{local}{path}")).unwrap();
    assert!(is_document(&url("/secret-entry.html")));
    for path in [
        "/",
        "/index.html",
        "/secret-entry.html?x=1",
        "/secret-entry.html#token",
        "/assets/secret-entry.html",
    ] {
        assert!(!is_document(&url(path)), "{path}");
    }
    for other in [
        "http://localhost:1430/secret-entry.html",
        "https://example.org/secret-entry.html",
        "https://tauri.localhost/secret-entry.html",
    ] {
        assert!(!is_document(&url::Url::parse(other).unwrap()), "{other}");
    }

    // Tauri answers a missing asset with index.html; under the entry label
    // that must load nothing, not the main app.
    let served = |path: &str, body: &'static str| {
        let mut response = tauri::http::Response::new(std::borrow::Cow::Borrowed(body.as_bytes()));
        entry_response(path, &mut response);
        let policy = response.headers().get("content-security-policy").cloned();
        (response.status().as_u16(), response.body().len(), policy)
    };
    let entry = r#"<head><meta name="buzz-document" content="secret-entry"></head>"#;
    assert_eq!(
        served(DOCUMENT, entry),
        (
            200,
            entry.len(),
            Some(tauri::http::HeaderValue::from_static(ENTRY_POLICY.trim()))
        )
    );
    assert_eq!(
        served(DOCUMENT, "<div id=root></div>"),
        (
            404,
            0,
            Some(tauri::http::HeaderValue::from_static(ENTRY_POLICY.trim()))
        )
    );
    assert_eq!(served("/assets/entry.js", "x"), (200, 1, None));
}

#[test]
fn credentials_stay_on_the_baseline_this_launch_was_issued() {
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.profile, PLUGIN, &f.slot, b"old")
        .unwrap();
    let manager = Ok(f.manager.clone());
    let custodian = f.vault.custodian().clone();
    let issued = custodian.custody().unwrap();
    // A sign-out here finishes after launch checked for one.
    custodian.advance_custody().unwrap();
    let native = Some((f.home.clone(), custodian.clone(), issued));
    let (vault, _) = HostSecrets::custody(&manager, native).unwrap();
    assert_eq!(
        vault.read(&f.viewer, &f.profile, PLUGIN, &f.slot).err(),
        Some(secret_vault::Error::Stale)
    );
    // Without a launch baseline nothing opens.
    assert_eq!(
        HostSecrets::custody(&manager, None).err(),
        Some(UNAVAILABLE.into())
    );
}
