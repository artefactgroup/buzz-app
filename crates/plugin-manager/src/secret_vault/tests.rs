use super::*;
use std::cell::RefCell;
use std::sync::Mutex;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Point {
    Custody,
    Retire,
}
thread_local! {
    static FAULTS: RefCell<Vec<Point>> = const { RefCell::new(Vec::new()) };
}
pub(super) fn fault(point: Point) -> Result<()> {
    FAULTS.with_borrow_mut(|faults| match faults.iter().position(|p| *p == point) {
        Some(index) => {
            faults.remove(index);
            Err(Error::Io("injected".into()))
        }
        None => Ok(()),
    })
}
fn inject(point: Point) {
    FAULTS.with_borrow_mut(|faults| faults.push(point));
}

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VALUE: &[u8] = b"sk-test-DUMMY-not-a-real-credential";

/// A key store in memory. `refuse` makes one account's operations fail;
/// `capacity` limits an item's size, as Windows does.
#[derive(Default)]
pub(crate) struct FakeKeys {
    items: Mutex<BTreeMap<String, Vec<u8>>>,
    refuse: Mutex<BTreeMap<String, StoreError>>,
    capacity: Option<usize>,
}
impl FakeKeys {
    fn check(&self, account: &str) -> std::result::Result<(), StoreError> {
        match self.refuse.lock().unwrap().get(account) {
            Some(error) => Err(*error),
            None => Ok(()),
        }
    }
    fn has(&self, account: &str) -> bool {
        self.items.lock().unwrap().contains_key(account)
    }
    fn item(&self, account: &str) -> Vec<u8> {
        self.items.lock().unwrap()[account].clone()
    }
    fn put(&self, account: &str, value: &[u8]) {
        self.items
            .lock()
            .unwrap()
            .insert(account.into(), value.to_vec());
    }
    fn refuse(&self, account: &str, error: StoreError) {
        self.refuse.lock().unwrap().insert(account.into(), error);
    }
}
impl Keys for FakeKeys {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError> {
        self.check(account)?;
        let item = self.items.lock().unwrap().get(account).cloned();
        item.map(Zeroizing::new).ok_or(StoreError::Absent)
    }
    fn update(&self, account: &str, change: Change<'_>) -> Result<()> {
        self.check(account)?;
        let mut items = self.items.lock().unwrap();
        let saved = items.get(account).cloned();
        change(saved.as_deref(), &mut |value| {
            items.insert(account.into(), value.to_vec());
            Ok(())
        })
    }
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError> {
        self.check(account)?;
        self.items
            .lock()
            .unwrap()
            .remove(account)
            .map(drop)
            .ok_or(StoreError::Absent)
    }
    fn list(&self, prefix: &str) -> std::result::Result<Vec<String>, StoreError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .keys()
            .filter(|account| account.starts_with(prefix))
            .cloned()
            .collect())
    }
    fn capacity(&self) -> Option<usize> {
        self.capacity
    }
}

const SERVICE: &str = "buzz-test";
const PLUGIN: &str = "example.plugin";

struct Fixture {
    dir: tempfile::TempDir,
    home: String,
    custodian: Custodian,
    keys: Arc<FakeKeys>,
    vault: Vault,
    profile: Profile,
}
/// A plugin home `home` with profile `p`, and a native location `data`, in
/// a temporary folder.
fn fixture() -> Fixture {
    fixture_with(FakeKeys::default())
}
fn fixture_with(keys: FakeKeys) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let home = home_id(&dir.path().join("home")).unwrap();
    let custodian = native(dir.path(), "data");
    let keys = Arc::new(keys);
    let vault = Vault::open(home.clone(), custodian.clone(), keys.clone(), 0);
    let profile = profile(dir.path(), "p");
    Fixture {
        dir,
        home,
        custodian,
        keys,
        vault,
        profile,
    }
}
fn native(dir: &Path, name: &str) -> Custodian {
    let data = dir.join(name);
    fs::create_dir_all(&data).unwrap();
    Custodian::new(&data, SERVICE, Build::Debug).unwrap()
}
fn profile(dir: &Path, name: &str) -> Profile {
    let home = dir.join("home");
    Profile::new(&home, name, &home.join("profiles").join(name)).unwrap()
}
impl Fixture {
    fn account(&self, viewer: &str) -> String {
        account(&self.home, self.custodian.id(), viewer)
    }
    fn reopen(&self) -> Vault {
        Vault::open(
            self.home.clone(),
            self.custodian.clone(),
            self.keys.clone(),
            self.custodian.custody().unwrap(),
        )
    }
    fn read(&self, slot: &SecretSlot) -> Result<Vec<u8>> {
        self.vault
            .read(A, &self.profile, PLUGIN, slot)
            .map(|value| value.to_vec())
    }
    fn save(&self, slot: &SecretSlot, value: &[u8]) -> Result<()> {
        self.vault.save(A, &self.profile, PLUGIN, slot, value)
    }
    fn rows(&self, viewer: &str) -> usize {
        Blob::decode(&self.keys.item(&self.account(viewer)))
            .unwrap()
            .rows
            .len()
    }
}
fn slot(id: &str, origin: &str) -> SecretSlot {
    SecretSlot {
        id: id.into(),
        label: id.into(),
        origins: vec![origin.into()],
        header: "authorization".into(),
        scheme: "Bearer".into(),
        methods: Vec::new(),
        path_prefixes: Vec::new(),
        request_headers: Vec::new(),
    }
}
fn api() -> SecretSlot {
    slot("api", "https://api.example.com")
}

#[test]
fn saved_credentials_round_trip_in_one_item_per_identity() {
    let f = fixture();
    // Nothing saved reads as missing and creates nothing.
    assert_eq!(f.read(&api()), Err(Error::Missing));
    assert!(f.keys.items.lock().unwrap().is_empty());
    f.save(&api(), VALUE).unwrap();
    assert_eq!(f.read(&api()).unwrap(), VALUE);
    let other = slot("other", "https://api.example.com");
    f.save(&other, b"second").unwrap();
    f.save(&api(), b"replaced").unwrap();
    assert_eq!(f.read(&api()).unwrap(), b"replaced");
    assert_eq!(f.read(&other).unwrap(), b"second");
    // One item holds them, naming no plugin or slot.
    let item = f.keys.item(&f.account(A));
    assert_eq!(f.keys.items.lock().unwrap().len(), 1);
    assert!(!item.windows(PLUGIN.len()).any(|w| w == PLUGIN.as_bytes()));
    assert_eq!(f.rows(A), 2);
    // Another identity and another profile see nothing.
    assert_eq!(
        f.vault.read(B, &f.profile, PLUGIN, &api()),
        Err(Error::Missing)
    );
    let q = profile(f.dir.path(), "q");
    assert_eq!(f.vault.read(A, &q, PLUGIN, &api()), Err(Error::Missing));
    f.vault.save(A, &q, PLUGIN, &api(), b"in-q").unwrap();
    assert_eq!(f.read(&api()).unwrap(), b"replaced");
    // Clearing removes one slot; the item stays.
    f.vault.clear(A, &f.profile, PLUGIN, "api").unwrap();
    assert_eq!(f.read(&api()), Err(Error::Missing));
    assert_eq!(f.read(&other).unwrap(), b"second");
    let long = [b'a'; 513];
    let bad: [&[u8]; 4] = [b"", b"has space", &long, "caf\u{e9}".as_bytes()];
    for bad in bad {
        assert_eq!(f.save(&api(), bad), Err(Error::Value));
    }
}

#[test]
fn the_next_write_drops_removed_and_reauthorized_slots_before_sizing() {
    let f = fixture_with(FakeKeys {
        capacity: Some(HEADER + 2 * (ROW + VALUE.len())),
        ..Default::default()
    });
    let (one, two) = (api(), slot("two", "https://api.example.com"));
    f.profile
        .authorize(PLUGIN, &policies(&[one.clone(), two.clone()]))
        .unwrap();
    f.save(&one, VALUE).unwrap();
    f.save(&two, VALUE).unwrap();
    // An update replaces `two` and changes `one`'s policy: the item is full
    // of rows neither can read, and the next save drops them first.
    let (changed, three) = (
        slot("api", "https://other.example.com"),
        slot("three", "https://api.example.com"),
    );
    f.profile
        .authorize(PLUGIN, &policies(&[changed.clone(), three.clone()]))
        .unwrap();
    f.save(&three, VALUE).unwrap();
    assert_eq!(f.rows(A), 1);
    // Back to the first policy: its old row is gone, not just unreadable.
    f.save(&changed, VALUE).unwrap();
    f.profile
        .authorize(PLUGIN, &policies(&[one.clone(), three.clone()]))
        .unwrap();
    f.vault.clear(A, &f.profile, PLUGIN, "none").unwrap();
    assert_eq!(f.rows(A), 1);
    assert_eq!(f.read(&one), Err(Error::Missing));
    // Clearing what isn't saved, with nothing to drop, writes nothing.
    let before = f.keys.item(&f.account(A));
    f.vault.clear(A, &f.profile, PLUGIN, "none").unwrap();
    assert_eq!(f.keys.item(&f.account(A)), before);
    // A read drops a removed slot's row too.
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&one)))
        .unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    assert_eq!(f.rows(A), 0);
}

#[test]
fn builds_homes_and_native_locations_never_share_an_item() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    let release = Custodian::new(&f.dir.path().join("data"), SERVICE, Build::Release).unwrap();
    let elsewhere = native(f.dir.path(), "elsewhere");
    let other_home = home_id(&f.dir.path().join("other")).unwrap();
    for (home, custodian) in [
        (f.home.clone(), release),
        (f.home.clone(), elsewhere),
        (other_home, f.custodian.clone()),
    ] {
        let vault = Vault::open(home, custodian, f.keys.clone(), 0);
        assert_eq!(
            vault.read(A, &f.profile, PLUGIN, &api()),
            Err(Error::Missing)
        );
    }
    assert_ne!(Build::Debug.service(), Build::Release.service());
}

#[test]
fn a_changed_policy_or_forgotten_plugin_never_reads_and_never_revives() {
    let f = fixture();
    let one = api();
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&one)))
        .unwrap();
    f.save(&one, VALUE).unwrap();
    // A label alone keeps it.
    let relabeled = SecretSlot {
        label: "Renamed".into(),
        ..one.clone()
    };
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&relabeled)))
        .unwrap();
    assert_eq!(f.read(&relabeled).unwrap(), VALUE);
    // Another authority, then the first again: still missing.
    let two = slot("api", "https://two.example.com");
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&two)))
        .unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&one)))
        .unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    // A slot that leaves the manifest and returns doesn't bring its row back.
    f.save(&one, VALUE).unwrap();
    f.profile.authorize(PLUGIN, &[]).unwrap();
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&one)))
        .unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    // Forgetting the plugin forgets every slot; other plugins keep theirs.
    f.save(&one, VALUE).unwrap();
    f.vault
        .save(A, &f.profile, "example.other", &one, b"kept")
        .unwrap();
    f.profile.forget(Some(PLUGIN)).unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    // The next write drops the forgotten row.
    f.save(&slot("x", "https://api.example.com"), VALUE)
        .unwrap();
    assert_eq!(f.rows(A), 2);
    assert_eq!(
        f.vault
            .read(A, &f.profile, "example.other", &one)
            .unwrap()
            .as_slice(),
        b"kept"
    );
    // Forgetting every plugin, or losing the file, forgets everything.
    f.profile.forget(None).unwrap();
    assert_eq!(
        f.vault.read(A, &f.profile, "example.other", &one),
        Err(Error::Missing)
    );
    f.vault
        .save(A, &f.profile, "example.other", &one, b"again")
        .unwrap();
    fs::remove_file(&f.profile.file).unwrap();
    assert_eq!(
        f.vault.read(A, &f.profile, "example.other", &one),
        Err(Error::Missing)
    );
    // The next write in this profile drops what it forgot that way, and
    // leaves other profiles' rows.
    let q = profile(f.dir.path(), "q");
    f.vault.save(A, &q, PLUGIN, &one, b"in-q").unwrap();
    f.save(&one, VALUE).unwrap();
    assert_eq!(f.rows(A), 2);
    assert_eq!(
        f.vault.read(A, &q, PLUGIN, &one).unwrap().as_slice(),
        b"in-q"
    );
    // Pruning right after forgetting drops the rows from every identity's
    // item, so the older file put back brings nothing back.
    f.vault.save(B, &f.profile, PLUGIN, &one, VALUE).unwrap();
    let older = fs::read(&f.profile.file).unwrap();
    f.profile.forget(Some(PLUGIN)).unwrap();
    f.vault.prune_all(&f.profile);
    fs::write(&f.profile.file, older).unwrap();
    assert_eq!(f.read(&one), Err(Error::Missing));
    assert_eq!(
        f.vault.read(B, &f.profile, PLUGIN, &one),
        Err(Error::Missing)
    );
    assert_eq!(
        f.vault.read(A, &q, PLUGIN, &one).unwrap().as_slice(),
        b"in-q"
    );
}

#[test]
fn a_writer_with_an_older_view_never_drops_newer_rows() {
    let f = fixture();
    f.profile.forget(Some(PLUGIN)).unwrap();
    let older = f.profile.read().unwrap().unwrap();
    f.profile.forget(Some(PLUGIN)).unwrap();
    f.profile.authorize(PLUGIN, &policies(&[api()])).unwrap();
    f.save(&api(), VALUE).unwrap();
    // The older incarnations forget nothing saved under newer ones.
    let forgets = f.profile.forgets(&older);
    let saved = Blob::decode(&f.keys.item(&f.account(A))).unwrap();
    assert!(saved.rows.iter().all(|(key, _)| !forgets(key)));
}

#[test]
fn an_unusable_incarnation_file_is_replaced_by_management_and_unreadable_to_reads() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    let good = fs::read_to_string(&f.profile.file).unwrap();
    // A counter that can't move again, or a file another account may write.
    let at_max = good.replace(
        r#""plugins":{}"#,
        &format!(
            r#""plugins":{{"{PLUGIN}":{{"incarnation":{},"slots":{{}}}}}}"#,
            u64::MAX
        ),
    );
    assert_ne!(at_max, good);
    fs::write(&f.profile.file, at_max).unwrap();
    assert!(matches!(f.read(&api()), Err(Error::Invalid(_))));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&f.profile.file, &good).unwrap();
        fs::set_permissions(&f.profile.file, fs::Permissions::from_mode(0o666)).unwrap();
        assert!(matches!(f.read(&api()), Err(Error::Invalid(_))));
        fs::set_permissions(&f.profile.file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    fs::write(&f.profile.file, b"{").unwrap();
    assert!(matches!(f.read(&api()), Err(Error::Invalid(_))));
    // Management starts it over, which forgets everything.
    f.profile.forget(Some(PLUGIN)).unwrap();
    assert_eq!(f.read(&api()), Err(Error::Missing));
    f.save(&api(), VALUE).unwrap();
    assert_eq!(f.read(&api()).unwrap(), VALUE);
}

#[test]
fn a_full_item_refuses_the_save_and_keeps_what_it_held() {
    let f = fixture_with(FakeKeys {
        capacity: Some(HEADER + 2 * (ROW + VALUE.len())),
        ..Default::default()
    });
    f.save(&api(), VALUE).unwrap();
    f.save(&slot("two", "https://api.example.com"), VALUE)
        .unwrap();
    assert_eq!(
        f.save(&slot("three", "https://api.example.com"), VALUE),
        Err(Error::Full)
    );
    assert_eq!(f.rows(A), 2);
    // Replacing one still fits.
    f.save(&api(), VALUE).unwrap();
    assert_eq!(OsKeys(Build::Debug).capacity().is_some(), cfg!(windows));
}

#[test]
fn a_malformed_item_is_unreadable_until_reset() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    let account = f.account(A);
    let row = vec![FORMAT];
    let short = [FORMAT, 0, 0, 0].to_vec();
    let mut truncated = row.clone();
    truncated.extend_from_slice(&[0; ROW]);
    truncated[HEADER + ROW - 1] = 9;
    let mut unknown = row.clone();
    unknown[0] = 1;
    for bad in [short, truncated, unknown] {
        f.keys.put(&account, &bad);
        assert_eq!(f.read(&api()), Err(Error::Unreadable));
        assert_eq!(f.save(&api(), VALUE), Err(Error::Unreadable));
        assert_eq!(f.keys.item(&account), bad);
    }
    f.vault.reset(A).unwrap();
    assert!(!f.keys.has(&account));
    f.save(&api(), VALUE).unwrap();
}

#[test]
fn a_form_opened_over_a_forgotten_row_sees_and_saves_over_none() {
    let f = fixture();
    f.profile.authorize(PLUGIN, &policies(&[api()])).unwrap();
    f.save(&api(), VALUE).unwrap();
    let changed = slot("api", "https://other.example.com");
    f.profile
        .authorize(PLUGIN, &policies(std::slice::from_ref(&changed)))
        .unwrap();
    // Looking drops the forgotten row, so no later read changes what it saw.
    let (state, seen) = f.vault.status(A, &f.profile, PLUGIN, &changed).unwrap();
    assert_eq!(state, SlotState::Missing);
    assert_eq!(f.rows(A), 0);
    f.vault
        .save_checked(
            A,
            &f.profile,
            PLUGIN,
            &changed,
            VALUE,
            Some(&seen),
            &mut |p| p(),
        )
        .unwrap();
}

#[test]
fn a_form_saves_only_through_its_gate_and_over_the_row_it_saw() {
    let f = fixture();
    let account = f.account(A);
    let q = profile(f.dir.path(), "q");
    let status = || f.vault.status(A, &f.profile, PLUGIN, &api());
    let save = |value: &[u8], seen: &Fingerprint, gate: Gate<'_>| {
        f.vault
            .save_checked(A, &f.profile, PLUGIN, &api(), value, Some(seen), gate)
    };
    // Another profile's row in the same item.
    let other = |value: &[u8]| f.vault.save(A, &q, PLUGIN, &api(), value).unwrap();
    let (state, absent) = status().unwrap();
    assert_eq!(state, SlotState::Missing);
    // A form closed before the write saves nothing, even a first item, and a
    // gate that allows the write without running it saves nothing either.
    assert_eq!(
        save(VALUE, &absent, &mut |_| Err(Error::Closed)),
        Err(Error::Closed)
    );
    assert_eq!(save(VALUE, &absent, &mut |_| Ok(())), Err(Error::Closed));
    assert!(!f.keys.has(&account));
    // Another row made the item since the form looked, and this slot is
    // still missing: the form saves into it. The gate runs under the item's
    // lock, after its read.
    other(b"other");
    save(VALUE, &absent, &mut |publish| {
        assert!(f.keys.items.try_lock().is_err());
        publish()
    })
    .unwrap();
    let (state, saved) = status().unwrap();
    assert_eq!(state, SlotState::Saved);
    // Other rows may change; this slot's row changing refuses, writing nothing.
    other(b"changed");
    let before = f.keys.item(&account);
    assert_eq!(
        save(b"new", &absent, &mut |publish| publish()),
        Err(Error::Changed)
    );
    assert_eq!(
        save(b"new", &saved, &mut |_| Err(Error::Closed)),
        Err(Error::Closed)
    );
    assert_eq!(f.keys.item(&account), before);
    save(b"new", &saved, &mut |publish| publish()).unwrap();
    assert_eq!(f.read(&api()).unwrap(), b"new");
    assert_eq!(
        save(b"newer", &saved, &mut |publish| publish()),
        Err(Error::Changed)
    );
    // Clearing goes through the gate too, unless there is nothing to clear.
    assert_eq!(
        f.vault
            .clear_checked(A, &f.profile, PLUGIN, "api", &mut |_| Err(Error::Closed)),
        Err(Error::Closed)
    );
    assert_eq!(status().unwrap().0, SlotState::Saved);
    f.vault
        .clear_checked(A, &f.profile, PLUGIN, "other", &mut |_| {
            panic!("nothing to write")
        })
        .unwrap();
    // Unreadable is shown as such, never as missing; a store failure is an error.
    f.keys.refuse(&account, StoreError::Denied);
    assert_eq!(status().err(), Some(Error::Store(StoreError::Denied)));
    f.keys.refuse.lock().unwrap().clear();
    f.keys.put(&account, b"not an item");
    let (state, unreadable) = status().unwrap();
    assert_eq!(state, SlotState::Unreadable);
    assert_eq!(
        save(VALUE, &unreadable, &mut |publish| publish()),
        Err(Error::Unreadable)
    );
    // Reset deletes nothing unless allowed at the moment it would start.
    assert_eq!(
        f.vault.reset_checked(A, &mut |_| Err(Error::Closed)),
        Err(Error::Closed)
    );
    assert!(f.keys.has(&account));
    f.vault.reset_checked(A, &mut |delete| delete()).unwrap();
    assert!(!f.keys.has(&account));
    assert_eq!(status().unwrap(), (SlotState::Missing, absent));
}

#[test]
fn a_refused_key_store_changes_nothing() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    let account = f.account(A);
    let before = f.keys.item(&account);
    f.keys.refuse(&account, StoreError::Denied);
    assert_eq!(f.read(&api()), Err(Error::Store(StoreError::Denied)));
    assert_eq!(f.save(&api(), b"x"), Err(Error::Store(StoreError::Denied)));
    assert_eq!(f.vault.reset(A), Err(Error::Store(StoreError::Denied)));
    assert_eq!(f.keys.item(&account), before);
}

fn intent(home: Option<&str>) -> Intent {
    let cleanup = Cleanup::new(&serde_json::json!({ "policy": 1 })).unwrap();
    Intent::new(
        false,
        false,
        Some(A.into()),
        "app".into(),
        home.map(String::from),
        cleanup,
    )
}

#[test]
fn a_signed_out_or_signing_out_process_touches_no_key() {
    let f = fixture();
    let intent = intent(Some(&f.home));
    // The native location's record alone commits a sign-out, once.
    assert!(f.custodian.commit(&intent).unwrap());
    assert!(!f.custodian.commit(&intent).unwrap());
    assert_eq!(f.custodian.pending().unwrap(), Some(Some(intent.clone())));
    // A refused key store would surface any call.
    f.keys.refuse(&f.account(A), StoreError::Denied);
    assert_eq!(f.save(&api(), VALUE), Err(Error::SigningOut));
    assert_eq!(f.read(&api()), Err(Error::SigningOut));
    assert_eq!(f.vault.reset(A), Err(Error::SigningOut));
    assert_eq!(f.vault.check(), Err(Error::SigningOut));
    f.keys.refuse.lock().unwrap().clear();
    f.custodian.retire().unwrap();
    f.save(&api(), VALUE).unwrap();
    assert!(f.custodian.commit(&intent).unwrap());
    f.custodian
        .retire_owner(f.keys.as_ref(), &f.home, A)
        .unwrap();
    f.custodian.advance_custody().unwrap();
    f.custodian.retire().unwrap();
    // A process that admitted custody before the sign-out stays fenced.
    assert_eq!(f.save(&api(), VALUE), Err(Error::Stale));
    assert_eq!(f.vault.check(), Err(Error::Stale));
    assert!(!f.keys.has(&f.account(A)));
    f.reopen()
        .save(A, &f.profile, PLUGIN, &api(), VALUE)
        .unwrap();
    // A malformed, oversized, unknown or unreleased record is pending too,
    // never absence.
    let record = f.custodian.slot();
    let current = String::from_utf8(serde_json::to_vec(&intent).unwrap()).unwrap();
    fs::write(&record, &current).unwrap();
    assert_eq!(f.custodian.pending().unwrap(), Some(Some(intent)));
    let duplicated = current.replace(r#""wipe":false"#, r#""wipe":false,"wipe":true"#);
    let unknown = current.replace(r#""version":2"#, r#""version":3"#);
    let extra = current.replace(r#""identifier""#, r#""context":"","identifier""#);
    let uncleaned = current.replace(r#","cleanup":{"policy":1}"#, "");
    let homeless = current.replace(&f.home, "not-a-home");
    assert_ne!(uncleaned, current);
    assert_ne!(homeless, current);
    let unreleased = format!(
        r#"{{"version":1,"wipe":false,"removeAgents":false,"owner":null,"identifier":"app","context":"{A}"}}"#
    );
    let oversized = vec![b' '; MAX_INTENT as usize + 1];
    for bad in [
        b"{".to_vec(),
        duplicated.into(),
        unknown.into(),
        extra.into(),
        uncleaned.into(),
        homeless.into(),
        unreleased.into(),
        oversized,
    ] {
        fs::write(&record, &bad).unwrap();
        assert_eq!(f.custodian.pending().unwrap(), Some(None));
        assert_eq!(f.read(&api()), Err(Error::SigningOut));
    }
    // Failing to read it is neither absence nor a malformed record.
    fs::remove_file(&record).unwrap();
    fs::create_dir(&record).unwrap();
    assert!(matches!(f.custodian.pending(), Err(Error::Io(_))));
}

/// The record sits beside the native app's own sign-out marker, so it is as
/// trusted as that folder; the record itself must be this account's.
#[cfg(unix)]
#[test]
fn a_sign_out_record_another_account_could_write_is_pending_but_never_trusted() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    let intent = intent(None);
    f.custodian.commit(&intent).unwrap();
    let record = f.custodian.slot();
    fs::set_permissions(&record, fs::Permissions::from_mode(0o622)).unwrap();
    assert_eq!(f.custodian.pending().unwrap(), Some(None));
    fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(f.custodian.pending().unwrap(), Some(Some(intent.clone())));
    // A link is never followed, even to a valid record.
    let aside = f.dir.path().join("aside.json");
    fs::rename(&record, &aside).unwrap();
    std::os::unix::fs::symlink(&aside, &record).unwrap();
    assert_eq!(f.custodian.pending().unwrap(), Some(None));
    fs::remove_file(&record).unwrap();
    assert_eq!(f.custodian.pending().unwrap(), None);
    // Cooperating app identifiers at one native location share the record.
    let other = Custodian::new(&f.dir.path().join("data"), SERVICE, Build::Debug).unwrap();
    fs::rename(&aside, &record).unwrap();
    assert_eq!(other.pending().unwrap(), Some(Some(intent)));
    let release = Custodian::new(&f.dir.path().join("data"), SERVICE, Build::Release).unwrap();
    assert_eq!(release.pending().unwrap(), None);
}

#[test]
fn failed_completion_steps_keep_the_intent_for_an_idempotent_retry() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    f.custodian.commit(&intent(Some(&f.home))).unwrap();
    let finish = |fault: Option<Point>| -> Result<()> {
        if let Some(point) = fault {
            inject(point);
        }
        f.custodian.retire_owner(f.keys.as_ref(), &f.home, A)?;
        f.custodian.advance_custody()?;
        f.custodian.retire()
    };
    // The key store refuses: nothing is deleted and the intent stays.
    f.keys.refuse(&f.account(A), StoreError::Denied);
    assert!(finish(None).is_err());
    assert!(f.keys.has(&f.account(A)));
    f.keys.refuse.lock().unwrap().clear();
    let state = || {
        (
            f.custodian.custody().unwrap(),
            f.custodian.pending().unwrap().is_some(),
        )
    };
    assert!(finish(Some(Point::Custody)).is_err());
    assert_eq!(state(), (0, true));
    assert!(finish(Some(Point::Retire)).is_err());
    assert_eq!(state(), (1, true));
    finish(None).unwrap();
    assert_eq!(state(), (2, false));
    assert!(!f.keys.has(&f.account(A)));
}

#[test]
fn signing_out_one_identity_stays_in_its_home_and_erasing_everything_in_its_location() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    f.vault.save(B, &f.profile, PLUGIN, &api(), VALUE).unwrap();
    let elsewhere = Vault::open(
        f.home.clone(),
        native(f.dir.path(), "elsewhere"),
        f.keys.clone(),
        0,
    );
    elsewhere
        .save(A, &f.profile, PLUGIN, &api(), VALUE)
        .unwrap();
    let other_home = home_id(&f.dir.path().join("other")).unwrap();
    Vault::open(other_home.clone(), f.custodian.clone(), f.keys.clone(), 0)
        .save(A, &f.profile, PLUGIN, &api(), VALUE)
        .unwrap();
    let other_home = account(&other_home, f.custodian.id(), A);
    let b = f.keys.item(&f.account(B));
    f.custodian
        .retire_owner(f.keys.as_ref(), &f.home, A)
        .unwrap();
    assert!(!f.keys.has(&f.account(A)));
    assert_eq!(f.keys.item(&f.account(B)), b);
    assert!(f.keys.has(&other_home));
    f.save(&api(), VALUE).unwrap();
    // An account that isn't an identity's is never deleted.
    let stray = format!("{}not-a-viewer", prefix(&f.home, f.custodian.id()));
    f.keys.put(&stray, b"x");
    // A failure doesn't stop the rest and is reported.
    f.keys.refuse(&f.account(B), StoreError::Denied);
    assert_eq!(
        f.custodian.remove_all(f.keys.as_ref()),
        Err(Error::Store(StoreError::Denied))
    );
    assert!(!f.keys.has(&f.account(A)));
    assert!(f.keys.has(&f.account(B)));
    // An erase covers every plugin home used here.
    assert!(!f.keys.has(&other_home));
    f.keys.refuse.lock().unwrap().clear();
    f.custodian.remove_all(f.keys.as_ref()).unwrap();
    assert!(!f.keys.has(&f.account(B)));
    assert!(f.keys.has(&stray));
    assert_eq!(f.keys.items.lock().unwrap().len(), 2);
}

#[test]
fn credentials_a_sign_out_couldnt_delete_stay_unavailable_until_deleted() {
    let f = fixture();
    f.save(&api(), VALUE).unwrap();
    f.vault.save(B, &f.profile, PLUGIN, &api(), VALUE).unwrap();
    let owed = Leftover {
        home: f.home.clone(),
        owner: Some(A.into()),
    };
    f.custodian.owe(owed).unwrap();
    // Only the owed identity is refused, to read and to save.
    assert_eq!(f.read(&api()), Err(Error::Owed));
    assert_eq!(f.save(&api(), VALUE), Err(Error::Owed));
    f.vault.read(B, &f.profile, PLUGIN, &api()).unwrap();
    // A retry the key store still refuses keeps it owed.
    f.keys.refuse(&f.account(A), StoreError::Denied);
    assert_eq!(f.custodian.settle(f.keys.as_ref()), Ok(true));
    assert_eq!(f.read(&api()), Err(Error::Owed));
    assert!(f.keys.has(&f.account(A)));
    f.keys.refuse.lock().unwrap().clear();
    // A reset deletes it and settles what was owed.
    f.vault.reset(A).unwrap();
    assert_eq!(f.custodian.settle(f.keys.as_ref()), Ok(false));
    assert_eq!(f.read(&api()), Err(Error::Missing));
    f.save(&api(), VALUE).unwrap();
    assert!(f.keys.has(&f.account(B)));
}

#[test]
fn native_locations_keep_their_names_without_unicode_conversion() {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    let name = <std::ffi::OsString as std::os::unix::ffi::OsStringExt>::from_vec(vec![0xff]);
    #[cfg(windows)]
    let name = <std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0xd800]);
    let path = dir.path().join(&name);
    let custodian = Custodian::new(&path, SERVICE, Build::Debug).unwrap();
    assert_ne!(
        home_id(&path).unwrap(),
        home_id(&dir.path().join("�")).unwrap()
    );
    assert_ne!(
        custodian.id(),
        Custodian::new(&dir.path().join("�"), SERVICE, Build::Debug)
            .unwrap()
            .id()
    );
    assert!(custodian.slot().parent().unwrap().ends_with(&name));
}

#[test]
fn profile_namespaces_are_stable_and_distinct() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("not-yet").join("home");
    let before = namespace(&home, "default").unwrap();
    fs::create_dir_all(&home).unwrap();
    assert_eq!(namespace(&home, "default").unwrap(), before);
    assert_ne!(namespace(&home, "other").unwrap(), before);
    assert_ne!(namespace(dir.path(), "default").unwrap(), before);
    assert!(namespace(&home, "Bad Profile").is_err());
}
