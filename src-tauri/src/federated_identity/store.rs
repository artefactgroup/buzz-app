//! Secure records plus durable, nonsensitive refusal markers outside wiped app data.
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use zeroize::{Zeroize, Zeroizing};

/// Not keyed by app identifier: like the human key, every Buzz copy of this
/// flavour shares each server's session per profile, and Sign out of Buzz
/// erases them all.
///
/// `just desktop me` keeps its own: plain debug builds never open the copies
/// it makes of Buzz.app's sign-ins, so they can't end Buzz.app's sessions.
pub(crate) fn service() -> &'static str {
    service_for(buzz_credential_store::reads_release_human())
}
fn service_for(me: bool) -> &'static str {
    match (cfg!(debug_assertions), me) {
        (false, _) => RELEASE_SERVICE,
        (true, false) => buzz_credential_store::distribution_name!(
            "xyz.block.buzz.desktop.federated-session.debug",
            ".federated-session.debug"
        ),
        (true, true) => buzz_credential_store::distribution_name!(
            "xyz.block.buzz.desktop.federated-session.debug-me",
            ".federated-session.debug-me"
        ),
    }
}
/// Buzz.app's, which `just desktop me` reads but never writes (`SecureStore::release`).
const RELEASE_SERVICE: &str = buzz_credential_store::distribution_name!(
    "xyz.block.buzz.desktop.federated-session",
    ".federated-session"
);
const MAX_BUNDLE: usize = 1024 * 1024;

pub(crate) type LoadedRecord = (Option<Zeroizing<Vec<u8>>>, Option<String>);
/// A secure item as read, if present.
type Item = Option<Zeroizing<Vec<u8>>>;

pub(crate) trait Store: Send + Sync {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str>;
    fn compare(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str>;
    fn load(&self) -> Result<LoadedRecord, &'static str>;
    fn remove(&self, expected: &[u8], revision: &str) -> Result<(), &'static str>;
    /// Whether Buzz.app may still hold the session at `revision`, which
    /// `just desktop me` borrowed: signing out here must not end it there.
    fn release_holds(&self, _revision: &str) -> bool {
        false
    }
}

pub(crate) struct SecureStore {
    pub(super) account: String,
    pub(super) root: PathBuf,
    /// Whether grants share the session's item; otherwise each record is an
    /// item of its own, as before bundles.
    pub(super) bundled: bool,
    /// In `just desktop me`, Buzz.app's records folder. Each item reads from
    /// there, read only, until this store first saves it: every save writes
    /// the item's index here first, so from then on this store's copy is the
    /// only one read, even once it is empty.
    pub(super) release: Option<PathBuf>,
}
/// Only macOS prompts once per item, and a Windows credential holds at most
/// 2,560 bytes, so only macOS bundles (as the native agent key bundle does).
pub(crate) const BUNDLED: bool = cfg!(target_os = "macos");

/// The one secure item per profile and configuration: the owner's session
/// record and every agent grant (or retirement record), each as its exact
/// bytes, so every update compares the slot it read. Grants outlive the session.
#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    bundle: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    grants: BTreeMap<String, String>,
}
impl Drop for Bundle {
    fn drop(&mut self) {
        self.session.zeroize();
        self.grants.values_mut().for_each(Zeroize::zeroize);
    }
}
/// Before bundles, the item held only the session record: read it as one.
fn decode(raw: &[u8]) -> Result<Bundle, &'static str> {
    if raw.len() > MAX_BUNDLE {
        return Err("storage-corrupt");
    }
    if let Ok(bundle) = serde_json::from_slice::<Bundle>(raw) {
        return if bundle.bundle == 1 {
            Ok(bundle)
        } else {
            Err("storage-corrupt")
        };
    }
    serde_json::from_slice::<super::Record>(raw).map_err(|_| "storage-corrupt")?;
    Ok(Bundle {
        bundle: 1,
        session: Some(text(raw)?),
        grants: BTreeMap::new(),
    })
}
fn text(raw: &[u8]) -> Result<String, &'static str> {
    String::from_utf8(raw.to_vec()).map_err(|_| "storage-corrupt")
}

// Session and grant transactions share one item. Serialize them within this
// process, so only another Buzz instance can find the account lock busy.
static TRANSACTIONS: Mutex<()> = Mutex::new(());

// Releasing the transaction must not wait for inherited/duplicated handles.
// This matches the existing credential-store account lock's explicit unlock.
// The file unlocks before the process guard (field 1) is released.
struct Transaction(
    std::fs::File,
    #[allow(dead_code)] std::sync::MutexGuard<'static, ()>,
);
impl Drop for Transaction {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

#[cfg(not(test))]
fn error(error: buzz_credential_store::Error) -> &'static str {
    use buzz_credential_store::Error;
    match error {
        Error::Denied => "storage-denied",
        Error::Corrupt | Error::Ambiguous => "storage-corrupt",
        Error::Busy => "storage-busy",
        Error::Changed | Error::Occupied => "session-changed",
        _ => "storage-unavailable",
    }
}

/// The OS secure items under `service()`.
#[cfg(not(test))]
mod items {
    use super::{error, service};
    use std::path::Path;
    use zeroize::Zeroizing;
    pub(super) fn read(
        _: &Path,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        read_in(service(), account)
    }
    /// Buzz.app's item, for `just desktop me`.
    pub(super) fn read_release(
        _: &Path,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        read_in(super::RELEASE_SERVICE, account)
    }
    fn read_in(service: &str, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        match buzz_credential_store::read_session(service, account) {
            Ok(value) => Ok(Some(value)),
            Err(buzz_credential_store::Error::Absent) => Ok(None),
            Err(value) => Err(error(value)),
        }
    }
    pub(super) fn helper_selected(_: &Path) -> bool {
        cfg!(all(target_os = "macos", debug_assertions))
            && std::env::var_os("BUZZ_DEV_CREDENTIAL_HELPER").is_some()
    }
    pub(super) fn compare(
        _: &Path,
        account: &str,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str> {
        buzz_credential_store::compare_session(service(), account, expected, replacement)
            .map_err(error)
    }
    /// While the result lives, Keychain calls fail instead of showing a prompt.
    #[cfg(target_os = "macos")]
    pub(super) fn quiet() -> Option<impl Sized> {
        security_framework::os::macos::keychain::SecKeychain::disable_user_interaction().ok()
    }
    pub(super) fn delete(_: &Path, account: &str) -> Result<(), &'static str> {
        match buzz_credential_store::delete_session(service(), account) {
            Ok(()) | Err(buzz_credential_store::Error::Absent) => Ok(()),
            Err(value) => Err(error(value)),
        }
    }
}

/// Test builds never touch OS credentials: items live in memory for roots a
/// test opts in with `enable`, and every other root is unavailable.
#[cfg(test)]
pub(crate) mod items {
    use std::{collections::HashMap, path::Path, path::PathBuf, sync::Mutex};
    use zeroize::Zeroizing;
    type Items = HashMap<PathBuf, HashMap<String, Vec<u8>>>;
    static ITEMS: Mutex<Option<Items>> = Mutex::new(None);
    // Each test arms its own roots, so parallel tests never take another's.
    static UNCERTAIN: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    static LOST: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    static HELPER_ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    pub(crate) fn uncertain_write(root: &Path) {
        HELPER_ROOTS.lock().unwrap().push(root.into());
        failed_write(root);
    }
    /// The next write at `root` lands but reports storage-unavailable.
    pub(crate) fn failed_write(root: &Path) {
        UNCERTAIN.lock().unwrap().push(root.into());
    }
    /// The next write at `root` reports storage-unavailable and lands nothing.
    pub(crate) fn lost_write(root: &Path) {
        LOST.lock().unwrap().push(root.into());
    }
    /// Whether `root` was armed in `hook`, disarming it.
    fn take(hook: &Mutex<Vec<PathBuf>>, root: &Path) -> bool {
        let mut roots = hook.lock().unwrap();
        let armed = roots.iter().position(|armed| armed == root);
        armed.map(|index| roots.swap_remove(index)).is_some()
    }
    pub(super) fn helper_selected(root: &Path) -> bool {
        HELPER_ROOTS
            .lock()
            .unwrap()
            .iter()
            .any(|armed| armed == root)
    }
    pub(crate) fn enable(root: &Path) {
        ITEMS
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .entry(root.into())
            .or_default();
    }
    pub(crate) fn with<T>(
        root: &Path,
        run: impl FnOnce(&mut HashMap<String, Vec<u8>>) -> T,
    ) -> Result<T, &'static str> {
        let mut items = ITEMS.lock().unwrap();
        let items = items.as_mut().and_then(|all| all.get_mut(root));
        items.map(run).ok_or("storage-unavailable")
    }
    pub(crate) fn read(
        root: &Path,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        with(root, |items| {
            items.get(account).cloned().map(Zeroizing::new)
        })
    }
    pub(crate) fn read_release(
        root: &Path,
        account: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        read(root, account)
    }
    pub(crate) fn compare(
        root: &Path,
        account: &str,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str> {
        if take(&LOST, root) {
            return Err("storage-unavailable");
        }
        with(root, |items| {
            if items.get(account).map(Vec::as_slice) != expected {
                return Err("session-changed");
            }
            match replacement {
                Some(value) => items.insert(account.into(), value.to_vec()),
                None => items.remove(account),
            };
            Ok(())
        })??;
        if take(&UNCERTAIN, root) {
            return Err("storage-unavailable");
        }
        Ok(())
    }
    pub(crate) fn delete(root: &Path, account: &str) -> Result<(), &'static str> {
        with(root, |items| {
            items.remove(account);
        })
    }
    #[cfg(target_os = "macos")]
    pub(super) fn quiet() -> Option<impl Sized> {
        Some(())
    }
}

impl SecureStore {
    /// This build's store for `account`, reading through to Buzz.app's in
    /// `just desktop me`, as that build reads Buzz.app's key.
    pub(crate) fn open(account: String) -> Result<Self, &'static str> {
        Self::open_as(account, buzz_credential_store::reads_release_human())
    }
    fn open_as(account: String, me: bool) -> Result<Self, &'static str> {
        let release = me
            .then(|| {
                dirs::data_dir()
                    .map(|path| path.join(format!(".{RELEASE_SERVICE}")))
                    .ok_or("storage-unavailable")
            })
            .transpose()?;
        Ok(Self {
            account,
            root: root_for(me)?,
            bundled: BUNDLED,
            release,
        })
    }
    /// Buzz.app's folder, while this store's item still reads from there.
    fn borrowed(&self) -> Option<&Path> {
        self.release.as_deref().filter(|_| !self.index().exists())
    }
    /// The item at `account` as this store reads it (see `release`).
    fn seen(&self, account: &str) -> Result<Item, &'static str> {
        match self.borrowed() {
            Some(release) => items::read_release(release, account),
            None => items::read(&self.root, account),
        }
    }
    fn marker(&self, root: &Path, revision: &str) -> Result<PathBuf, &'static str> {
        let revision = uuid::Uuid::parse_str(revision).map_err(|_| "storage-corrupt")?;
        Ok(root.join(format!("{}.{revision}.refused", self.account)))
    }
    fn index(&self) -> PathBuf {
        self.root.join(format!("{}.record", self.account))
    }
    /// Every cooperating FI reader/writer holds this account lock across both
    /// the secure-record operation and its nonsensitive refusal marker.
    fn lock(&self) -> Result<Transaction, &'static str> {
        let process = TRANSACTIONS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        fs::create_dir_all(&self.root).map_err(|_| "storage-unavailable")?;
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join(format!("{}.lock", self.account)))
            .map_err(|_| "storage-unavailable")?;
        // std reports contention as WouldBlock on every OS, including
        // Windows' lock violation, as the credential-store lock relies on.
        file.try_lock().map_err(|error| match error {
            fs::TryLockError::WouldBlock => "storage-busy",
            fs::TryLockError::Error(_) => "storage-unavailable",
        })?;
        Ok(Transaction(file, process))
    }
    fn refused(&self, revision: &str) -> Result<Option<String>, &'static str> {
        self.refused_in(&self.root, revision)
    }
    fn refused_in(&self, root: &Path, revision: &str) -> Result<Option<String>, &'static str> {
        match fs::read_to_string(self.marker(root, revision)?) {
            Ok(contents) if contents == revision => Ok(Some(contents)),
            Ok(_) => Err("storage-corrupt"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err("storage-unavailable"),
        }
    }
    fn refuse(&self, revision: &str) -> Result<(), &'static str> {
        fs::create_dir_all(&self.root).map_err(|_| "storage-unavailable")?;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(self.marker(&self.root, revision)?)
            .map_err(|_| "storage-unavailable")?;
        use std::io::Write;
        file.write_all(revision.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "storage-unavailable")
    }
    fn clear_refusal(&self, revision: &str) -> Result<(), &'static str> {
        match fs::remove_file(self.marker(&self.root, revision)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("storage-unavailable"),
        }
    }
    /// This store's item as read, and the bundle it reads (which, borrowed,
    /// is Buzz.app's: the first save copies it here).
    fn bundle(&self) -> Result<(Item, Bundle), &'static str> {
        let raw = items::read(&self.root, &self.account)?;
        let borrowed = self.borrowed().is_some();
        let seen = match borrowed {
            true => self.seen(&self.account)?,
            false => raw.clone(),
        };
        let mut bundle = match seen.as_deref() {
            Some(raw) => decode(raw)?,
            None => Bundle::default(),
        };
        // A device-bound session's key is in Buzz.app's Keychain, so `me`
        // signs in on its own instead: it never holds, ends or retires it.
        if borrowed
            && bundle
                .session
                .as_deref()
                .is_some_and(|session| super::is_bound_record(session.as_bytes()))
        {
            bundle.session.zeroize();
            bundle.session = None;
        }
        Ok((raw, bundle))
    }
    /// Replaces the item read as `current` with `bundle`, deleting it once
    /// empty, and returns what it wrote. Session replacements through a helper
    /// remain refused until their write succeeds.
    fn save(&self, current: Option<&[u8]>, bundle: &mut Bundle) -> Result<Item, &'static str> {
        let next = self.encode(bundle)?;
        if let Some(release) = self.borrowed() {
            self.copy_refusal(release, bundle)?;
        }
        self.commit(current, next.as_deref().map(Vec::as_slice))?;
        Ok(next)
    }
    /// Replaces this store's item read as `current`, indexing it first.
    fn commit(&self, current: Option<&[u8]>, next: Option<&[u8]>) -> Result<(), &'static str> {
        let borrowed = self.borrowed().is_some();
        // Register before writing any secret. Buzz identity deletion walks these
        // public account keys even after configuration or profile changes.
        fs::create_dir_all(&self.root).map_err(|_| "storage-unavailable")?;
        fs::write(self.index(), b"1").map_err(|_| "storage-unavailable")?;
        let written = items::compare(&self.root, &self.account, current, next);
        // A first write in `me` that left the item as it was keeps reading Buzz.app's.
        if borrowed
            && written.is_err()
            && items::read(&self.root, &self.account)
                .is_ok_and(|item| item.as_deref().map(Vec::as_slice) == current)
        {
            let _ = fs::remove_file(self.index());
        }
        written
    }
    /// What `save` writes for `bundle`: nothing once it is empty.
    fn encode(&self, bundle: &mut Bundle) -> Result<Item, &'static str> {
        bundle.bundle = 1;
        let next = if bundle.session.is_none() && bundle.grants.is_empty() {
            None
        } else if !self.bundled {
            // Never drop grants another platform's bundle may hold.
            if !bundle.grants.is_empty() {
                return Err("storage-corrupt");
            }
            bundle
                .session
                .as_ref()
                .map(|session| Zeroizing::new(session.as_bytes().to_vec()))
        } else {
            let next = serde_json::to_vec(&*bundle).map_err(|_| "storage-corrupt")?;
            Some(Zeroizing::new(next))
        };
        if next.as_ref().is_some_and(|next| next.len() > MAX_BUNDLE) {
            return Err("storage-unavailable");
        }
        Ok(next)
    }
    /// Before the first save in `me` stops `load` reading Buzz.app's refusal
    /// markers: refuse here a session it copies that Buzz.app refused.
    fn copy_refusal(&self, release: &Path, bundle: &Bundle) -> Result<(), &'static str> {
        let Some(session) = bundle.session.as_deref() else {
            return Ok(());
        };
        let record: super::Record = serde_json::from_str(session).map_err(|_| "storage-corrupt")?;
        match self.refused_in(release, &record.revision)? {
            Some(_) => self.refuse(&record.revision),
            None => Ok(()),
        }
    }
    /// Compare-and-swap the session slot, keeping every grant.
    fn swap(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str> {
        let (raw, mut bundle) = self.bundle()?;
        if bundle.session.as_deref().map(str::as_bytes) != expected {
            return Err("session-changed");
        }
        let guarded = match replacement {
            Some(value) if items::helper_selected(&self.root) => {
                let record: super::Record =
                    serde_json::from_slice(value).map_err(|_| "storage-corrupt")?;
                if self.refused(&record.revision)?.is_none() {
                    self.refuse(&record.revision)?;
                    Some(record.revision.clone())
                } else {
                    None
                }
            }
            _ => None,
        };
        bundle.session.zeroize();
        bundle.session = replacement.map(text).transpose()?;
        self.save(raw.as_deref().map(Vec::as_slice), &mut bundle)?;
        if let Some(revision) = guarded {
            self.clear_refusal(&revision)?;
        }
        Ok(())
    }
    /// The store for `key`'s own item, as before bundles.
    fn item(&self, key: &str) -> Self {
        Self {
            account: key.into(),
            root: self.root.clone(),
            bundled: false,
            release: self.release.clone(),
        }
    }
    /// The grant (or retirement) record at `key`. Only absence from a
    /// successfully loaded bundle moves the pre-bundle item at `key` into it,
    /// and that item is deleted once the bundle holding it is written and
    /// read back.
    pub(crate) fn grant(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        if !self.bundled {
            let _transaction = self.item(key).lock()?;
            return self.item(key).seen(key);
        }
        let _transaction = self.lock()?;
        let (raw, mut bundle) = self.bundle()?;
        if let Some(value) = bundle.grants.get(key) {
            return Ok(Some(Zeroizing::new(value.as_bytes().to_vec())));
        }
        let Some(value) = self.seen(key)? else {
            return Ok(None);
        };
        bundle.grants.insert(key.into(), text(&value)?);
        let written = self.save(raw.as_deref().map(Vec::as_slice), &mut bundle)?;
        if items::read(&self.root, &self.account)?.as_deref() != written.as_deref() {
            return Err("storage-corrupt");
        }
        self.retire_item(key);
        Ok(Some(value))
    }
    /// Replaces or, with `None`, deletes the grant record at `key`. A deletion
    /// removes the pre-bundle item first, so a failure never lets a later read
    /// move it back; a write saves the bundle first, which reads then prefer.
    pub(crate) fn set_grant(&self, key: &str, value: Option<&[u8]>) -> Result<(), &'static str> {
        if !self.bundled {
            let item = self.item(key);
            let _transaction = item.lock()?;
            let Some(value) = value else {
                return self.forget_item(key);
            };
            // Indexed before the write, so a full Buzz sign-out erases it.
            let current = items::read(&self.root, key)?;
            return item.commit(current.as_deref().map(Vec::as_slice), Some(value));
        }
        let _transaction = self.lock()?;
        let (raw, mut bundle) = self.bundle()?;
        let raw = raw.as_deref().map(Vec::as_slice);
        match value {
            Some(value) => {
                if let Some(mut old) = bundle.grants.insert(key.into(), text(value)?) {
                    old.zeroize();
                }
                self.save(raw, &mut bundle)?;
                self.retire_item(key);
                Ok(())
            }
            None => {
                self.forget_item(key)?;
                match bundle.grants.remove(key) {
                    Some(mut old) => {
                        old.zeroize();
                        self.save(raw, &mut bundle).map(drop)
                    }
                    // Saved anyway in `me`, so Buzz.app's is not read again.
                    None if self.borrowed().is_some() => self.save(raw, &mut bundle).map(drop),
                    None => Ok(()),
                }
            }
        }
    }
    /// Cleans up the pre-bundle item at `key` once the bundle holds its
    /// record. The commit stands: a failed cleanup keeps the item and its
    /// index, which the bundle's copy overrides, for the next write or delete
    /// of `key`, or the boot erase owner, to retry.
    fn retire_item(&self, key: &str) {
        let _ = self.forget_item(key);
    }
    /// Deletes the pre-bundle item at `key`, then its index entry. A failed
    /// deletion keeps the entry for the boot erase owner.
    fn forget_item(&self, key: &str) -> Result<(), &'static str> {
        items::delete(&self.root, key)?;
        let index = self.root.join(format!("{key}.record"));
        // In `me`, indexed, so Buzz.app's item is not read again.
        if self.release.is_some() {
            return fs::write(index, b"1").map_err(|_| "storage-unavailable");
        }
        match fs::remove_file(index) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("storage-unavailable"),
        }
    }
}

impl Store for SecureStore {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
        let (_, bundle) = self.bundle()?;
        Ok(bundle
            .session
            .as_ref()
            .map(|session| Zeroizing::new(session.as_bytes().to_vec())))
    }
    fn compare(
        &self,
        expected: Option<&[u8]>,
        replacement: Option<&[u8]>,
    ) -> Result<(), &'static str> {
        let _transaction = self.lock()?;
        self.swap(expected, replacement)
    }
    fn load(&self) -> Result<LoadedRecord, &'static str> {
        let _transaction = self.lock()?;
        let raw = self.read()?;
        let refusal = match raw.as_ref() {
            Some(raw) if raw.len() <= 64 * 1024 => {
                let record: super::Record =
                    serde_json::from_slice(raw).map_err(|_| "storage-corrupt")?;
                // Borrowed, either copy's refusal holds.
                match (self.refused(&record.revision)?, self.borrowed()) {
                    (None, Some(release)) => self.refused_in(release, &record.revision)?,
                    (refusal, _) => refusal,
                }
            }
            Some(_) => return Err("storage-corrupt"),
            None => None,
        };
        Ok((raw, refusal))
    }
    fn remove(&self, expected: &[u8], revision: &str) -> Result<(), &'static str> {
        // Refusal must also survive contention with another Buzz instance.
        // Revision-scoped files cannot overwrite a newer record's refusal.
        self.refuse(revision)?;
        let _transaction = self.lock()?;
        self.swap(Some(expected), None)?;
        // The record is gone, so the removal stands. A marker left behind
        // only keeps refusing this removed revision if it is ever put back.
        if let Err(error) = self.clear_refusal(revision) {
            eprintln!("A removed sign-in's refusal marker was not cleared: {error}");
        }
        Ok(())
    }
    fn release_holds(&self, revision: &str) -> bool {
        let Some(release) = &self.release else {
            return false;
        };
        let read = items::read_release(release, &self.account)
            .and_then(|raw| raw.map(|raw| decode(&raw)).transpose());
        match read {
            Ok(Some(bundle)) => bundle.session.as_deref().is_some_and(|session| {
                serde_json::from_str::<super::Record>(session)
                    .map_or(true, |record| record.revision == revision)
            }),
            Ok(None) => false,
            // What can't be read may still be Buzz.app's.
            Err(_) => true,
        }
    }
}

/// Key of one agent's grant inside the owner's bundle, and of its item from
/// before bundles: same profile and deployment scoping, its own key.
pub(crate) fn agent_grant_key(account: &str, owner: &str, agent: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!(
        "agent-grant\0{account}\0{owner}\0{agent}"
    )))
}

pub(crate) fn root() -> Result<PathBuf, &'static str> {
    root_for(buzz_credential_store::reads_release_human())
}
fn root_for(me: bool) -> Result<PathBuf, &'static str> {
    dirs::data_dir()
        .map(|path| path.join(format!(".{}", service_for(me))))
        .ok_or("storage-unavailable")
}

/// Called before the existing boot owner deletes the human key or opens a WebView.
pub(crate) fn remove_all(root: PathBuf) -> Result<(), String> {
    let entries = match fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("Federated session removal could not access storage".into()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "Federated session removal failed")?;
        let path = entry.path();
        let extension = path.extension().and_then(|value| value.to_str());
        // Builderlab customers' servers, listed so each launch adds them
        // (`Customers`): with their sessions and grants gone, so is the list.
        // So are the times sign-ins ended (`endings`), with or without a
        // session still saved, and a list one was writing.
        if matches!(extension, Some("customers" | "endings" | "endings-new")) {
            match fs::remove_file(&path) {
                Ok(()) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("Federated session removal failed".into()),
            }
        }
        if extension != Some("record") {
            continue;
        }
        let account = path.file_stem().and_then(|value| value.to_str());
        let Some(account) = account else { continue };
        if account.len() != 64 || !account.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let store = SecureStore {
            account: account.to_owned(),
            root: root.clone(),
            bundled: BUNDLED,
            release: None,
        };
        let _transaction = store.lock()?;
        // A bound session's device key is named only by its record, which the
        // delete below removes, so retire the key first. Only macOS stores
        // device keys, so only macOS reads the record. This is best effort:
        // a Keychain that refuses the read or the delete must not stop Sign out
        // of Buzz, and leaves an unused key. The read never prompts: it runs
        // before any window, and an item another signed copy wrote must not
        // show a Keychain dialog. An unreadable slot still wipes; the delete
        // needs neither its schema nor read permission.
        #[cfg(target_os = "macos")]
        {
            let _quiet = items::quiet();
            let session = store
                .bundle()
                .ok()
                .and_then(|(_, mut bundle)| bundle.session.take())
                .map(Zeroizing::new);
            if let Some(session) = session {
                if let Err(error) = super::retire_stored_key(session.as_bytes()) {
                    eprintln!("A wiped sign-in's device key was not removed: {error}");
                }
            }
        }
        // The boot owner's durable pending sign-out fences all app activity.
        items::delete(&root, account)?;
        fs::remove_file(&path).map_err(|_| "Federated session index removal failed")?;
    }
    // With every record gone, so are the refusals, including those of an
    // account with no record left: a busy or failed sign-out of a borrowed
    // session leaves one, which in `me` would refuse Buzz.app's same session
    // once the next launch reads it again.
    let refusals = fs::read_dir(&root).map_err(|_| "Federated session removal failed")?;
    for refusal in refusals.flatten() {
        let name = refusal.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((account, rest)) = name.split_once('.') else {
            continue;
        };
        if account.len() != 64
            || !account.bytes().all(|b| b.is_ascii_hexdigit())
            || !rest.ends_with(".refused")
        {
            continue;
        }
        match fs::remove_file(refusal.path()) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Federated session removal failed".into()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The account lock as another Buzz instance holds it.
    fn elsewhere(store: &SecureStore) -> fs::File {
        fs::create_dir_all(&store.root).unwrap();
        let path = store.root.join(format!("{}.lock", store.account));
        let file = fs::File::create(path).unwrap();
        file.try_lock().unwrap();
        file
    }
    fn secure(root: &tempfile::TempDir) -> SecureStore {
        items::enable(root.path());
        SecureStore {
            account: "ab".repeat(32),
            root: root.path().into(),
            bundled: true,
            release: None,
        }
    }
    fn item(store: &SecureStore, account: &str) -> Option<Vec<u8>> {
        items::read(&store.root, account)
            .unwrap()
            .map(|raw| raw.to_vec())
    }

    #[test]
    fn identity_wipe_ignores_stray_indices_and_retains_failed_deletions() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("stray.record"), b"unrelated").unwrap();
        assert!(remove_all(root.path().into()).is_ok());
        let account = "ab".repeat(32);
        let index = root.path().join(format!("{account}.record"));
        fs::write(&index, b"1").unwrap();
        let store = SecureStore {
            account,
            root: root.path().into(),
            bundled: true,
            release: None,
        };
        let held = elsewhere(&store);
        assert_eq!(remove_all(root.path().into()), Err("storage-busy".into()));
        assert!(index.exists());
        drop(held);
        // This root denies secure-store access. A failed delete must leave
        // its index for the boot owner's pending sign-out retry.
        assert_eq!(
            remove_all(root.path().into()),
            Err("storage-unavailable".into())
        );
        assert!(index.exists());
    }

    #[test]
    fn one_item_holds_the_session_and_every_grant_and_the_wipe_erases_it() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let session = super::super::tests::record();
        store.compare(None, Some(&session.raw)).unwrap();
        let (first, second) = (
            agent_grant_key(&store.account, "owner", "one"),
            agent_grant_key(&store.account, "owner", "two"),
        );
        store.set_grant(&first, Some(b"grant one")).unwrap();
        store.set_grant(&second, Some(b"retiring")).unwrap();
        assert_eq!(items::with(root.path(), |all| all.len()), Ok(1));
        assert_eq!(store.read().unwrap().unwrap().as_slice(), &session.raw[..]);
        assert_eq!(
            store.grant(&first).unwrap().unwrap().as_slice(),
            b"grant one"
        );

        // Each update compares the whole item: a stale session is refused and
        // changes nothing, and the session's removal keeps every grant.
        let stale = super::super::tests::record();
        assert_eq!(
            store.compare(Some(&stale.raw), None),
            Err("session-changed")
        );
        store
            .remove(&session.raw, &session.record.revision)
            .unwrap();
        assert!(store.refused(&session.record.revision).unwrap().is_none());
        assert!(store.read().unwrap().is_none());
        assert_eq!(
            store.grant(&second).unwrap().unwrap().as_slice(),
            b"retiring"
        );
        // The item goes once its last record does.
        store.set_grant(&first, None).unwrap();
        store.set_grant(&first, None).unwrap();
        assert!(item(&store, &store.account).is_some());
        store.set_grant(&second, None).unwrap();
        assert!(item(&store, &store.account).is_none());

        store.set_grant(&first, Some(b"grant one")).unwrap();
        assert!(store.index().exists());
        remove_all(root.path().into()).unwrap();
        assert!(item(&store, &store.account).is_none());
        assert!(!store.index().exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_wipe_retires_the_device_key_its_record_names() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let key = super::super::dpop::DeviceKey::create(super::super::config::DpopMode::Software)
            .unwrap();
        key.retain();
        let handle = key.handle().to_owned();
        let record = super::super::Record {
            version: 2,
            device_key: Some(handle.clone()),
            dpop_mode: Some(super::super::config::DpopMode::Software),
            fingerprint: "fingerprint".into(),
            revision: uuid::Uuid::new_v4().to_string(),
            session_token: "fixture-session-token".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
            email: None,
        };
        let raw = serde_json::to_vec(&record).unwrap();
        store.compare(None, Some(&raw)).unwrap();
        remove_all(root.path().into()).unwrap();
        assert!(item(&store, &store.account).is_none());
        assert!(super::super::dpop::DeviceKey::load(
            &handle,
            super::super::config::DpopMode::Software
        )
        .is_err());
    }

    #[test]
    fn uncertain_helper_save_keeps_the_replacement_refused() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let previous = super::super::tests::record();
        let replacement = super::super::tests::record();
        store.compare(None, Some(&previous.raw)).unwrap();
        items::uncertain_write(root.path());
        assert_eq!(
            store.compare(Some(&previous.raw), Some(&replacement.raw)),
            Err("storage-unavailable")
        );
        let (stored, refusal) = store.load().unwrap();
        assert_eq!(stored.unwrap().as_slice(), replacement.raw.as_slice());
        assert_eq!(
            refusal.as_deref(),
            Some(replacement.record.revision.as_str())
        );
        assert_eq!(
            store.remove(&previous.raw, &previous.record.revision),
            Err("session-changed")
        );
        assert!(store
            .refused(&replacement.record.revision)
            .unwrap()
            .is_some());
        let next = super::super::tests::record();
        store
            .compare(Some(&replacement.raw), Some(&next.raw))
            .unwrap();
        let (stored, refusal) = store.load().unwrap();
        assert_eq!(stored.unwrap().as_slice(), next.raw.as_slice());
        assert!(refusal.is_none());
    }

    #[test]
    fn a_session_item_from_before_bundles_is_read_and_replaced_in_place() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let session = super::super::tests::record();
        items::compare(root.path(), &store.account, None, Some(&session.raw)).unwrap();
        let (raw, refusal) = store.load().unwrap();
        assert_eq!(raw.unwrap().as_slice(), &session.raw[..]);
        assert!(refusal.is_none());

        let key = agent_grant_key(&store.account, "owner", "agent");
        store.set_grant(&key, Some(b"grant")).unwrap();
        assert_eq!(store.read().unwrap().unwrap().as_slice(), &session.raw[..]);
        let renewed = super::super::tests::record();
        store
            .compare(Some(&session.raw), Some(&renewed.raw))
            .unwrap();
        assert_eq!(store.read().unwrap().unwrap().as_slice(), &renewed.raw[..]);
        assert_eq!(store.grant(&key).unwrap().unwrap().as_slice(), b"grant");

        // Anything else is corrupt, never an empty bundle to write over.
        items::compare(
            root.path(),
            &store.account,
            item(&store, &store.account).as_deref(),
            Some(b"{}"),
        )
        .unwrap();
        assert_eq!(store.read().err(), Some("storage-corrupt"));
        assert_eq!(
            store.set_grant(&key, Some(b"other")),
            Err("storage-corrupt")
        );
        assert_eq!(
            item(&store, &store.account).as_deref(),
            Some(b"{}".as_slice())
        );
    }

    #[test]
    fn grant_items_from_before_bundles_move_in_only_from_a_loaded_bundle() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let (key, other) = (
            agent_grant_key(&store.account, "owner", "agent"),
            agent_grant_key(&store.account, "owner", "other"),
        );
        let index = |key: &str| root.path().join(format!("{key}.record"));
        for key in [&key, &other] {
            items::compare(root.path(), key, None, Some(b"old grant")).unwrap();
            fs::write(index(key), b"1").unwrap();
        }

        // An unreadable bundle never takes or loses the old item.
        items::compare(root.path(), &store.account, None, Some(b"corrupt")).unwrap();
        assert_eq!(store.grant(&key).err(), Some("storage-corrupt"));
        assert!(item(&store, &key).is_some() && index(&key).exists());
        items::delete(root.path(), &store.account).unwrap();

        // Moved in, then the old item and its index go.
        assert_eq!(store.grant(&key).unwrap().unwrap().as_slice(), b"old grant");
        assert!(item(&store, &key).is_none() && !index(&key).exists());
        assert_eq!(store.grant(&key).unwrap().unwrap().as_slice(), b"old grant");
        // The bundle's copy wins over an old item that reappears.
        items::compare(root.path(), &key, None, Some(b"stale")).unwrap();
        assert_eq!(store.grant(&key).unwrap().unwrap().as_slice(), b"old grant");
        // A write or delete also retires the old item, so it cannot move back.
        store.set_grant(&key, Some(b"new grant")).unwrap();
        assert!(item(&store, &key).is_none());
        store.set_grant(&other, None).unwrap();
        assert!(item(&store, &other).is_none() && !index(&other).exists());
        assert!(store.grant(&other).unwrap().is_none());
        assert_eq!(store.grant(&key).unwrap().unwrap().as_slice(), b"new grant");
    }

    #[test]
    fn a_committed_grant_stands_when_cleaning_up_its_old_item_fails() {
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let (written, migrated) = (
            agent_grant_key(&store.account, "owner", "written"),
            agent_grant_key(&store.account, "owner", "migrated"),
        );
        // A directory where the index file belongs makes its removal fail.
        for key in [&written, &migrated] {
            items::compare(root.path(), key, None, Some(b"old grant")).unwrap();
            fs::create_dir(root.path().join(format!("{key}.record"))).unwrap();
        }
        assert_eq!(store.set_grant(&written, Some(b"reservation")), Ok(()));
        assert_eq!(
            store.grant(&written).unwrap().unwrap().as_slice(),
            b"reservation"
        );
        assert_eq!(
            store.grant(&migrated).unwrap().unwrap().as_slice(),
            b"old grant"
        );
        // The index stays for a retry, which an explicit delete still reports.
        assert!(root.path().join(format!("{migrated}.record")).exists());
        assert_eq!(store.set_grant(&migrated, None), Err("storage-unavailable"));
        assert!(store.grant(&migrated).unwrap().is_some());
    }

    #[test]
    fn without_bundles_each_record_keeps_an_item_within_the_windows_limit() {
        let root = tempfile::tempdir().unwrap();
        let store = SecureStore {
            bundled: false,
            ..secure(&root)
        };
        let session = super::super::tests::record();
        store.compare(None, Some(&session.raw)).unwrap();
        let grant = [b'g'; 600];
        let keys: Vec<_> = (0..8)
            .map(|agent| agent_grant_key(&store.account, "owner", &agent.to_string()))
            .collect();
        for key in &keys {
            store.set_grant(key, Some(&grant)).unwrap();
            assert!(root.path().join(format!("{key}.record")).exists());
        }
        // A Windows credential holds 2,560 bytes of UTF-16: no item grows
        // with the number of agents, and the session item is the bare record.
        let sizes = items::with(root.path(), |all| {
            all.values().map(Vec::len).collect::<Vec<_>>()
        });
        let sizes = sizes.unwrap();
        assert_eq!(sizes.len(), 1 + keys.len());
        assert!(sizes.iter().all(|size| size * 2 <= 2560));
        assert_eq!(item(&store, &store.account).unwrap(), session.raw.to_vec());
        assert_eq!(
            store.grant(&keys[0]).unwrap().unwrap().as_slice(),
            &grant[..]
        );

        store
            .remove(&session.raw, &session.record.revision)
            .unwrap();
        assert!(item(&store, &store.account).is_none());
        store.set_grant(&keys[0], None).unwrap();
        assert!(!root.path().join(format!("{}.record", keys[0])).exists());
        assert!(store.grant(&keys[0]).unwrap().is_none());
        remove_all(root.path().into()).unwrap();
        assert_eq!(items::with(root.path(), |all| all.len()), Ok(0));
    }

    #[test]
    fn grant_and_session_transactions_in_one_process_queue_rather_than_fail() {
        let root = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(secure(&root));
        let keys: Vec<_> = (0..8)
            .map(|agent| agent_grant_key(&store.account, "owner", &agent.to_string()))
            .collect();
        std::thread::scope(|scope| {
            for key in &keys {
                let store = store.clone();
                scope.spawn(move || store.set_grant(key, Some(b"grant")).unwrap());
            }
        });
        for key in &keys {
            assert!(store.grant(key).unwrap().is_some());
        }
        // Another instance holding the lock is still reported, not waited on.
        let held = elsewhere(&store);
        assert_eq!(store.grant(&keys[0]).err(), Some("storage-busy"));
        drop(held);
    }

    #[test]
    fn a_stale_copys_removal_keeps_its_refusal_and_the_newer_session() {
        let root = tempfile::tempdir().unwrap();
        // Two Buzz copies on one item: B replaces the session A still holds.
        let (a, b) = (secure(&root), secure(&root));
        let (old, newer) = (super::super::tests::record(), super::super::tests::record());
        a.compare(None, Some(&old.raw)).unwrap();
        b.compare(Some(&old.raw), Some(&newer.raw)).unwrap();
        assert_eq!(
            a.remove(&old.raw, &old.record.revision),
            Err("session-changed")
        );
        assert_eq!(b.read().unwrap().unwrap().as_slice(), &newer.raw[..]);
        // A's old record stays refused if it is ever put back.
        assert!(a.refused(&old.record.revision).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_removal_stands_when_clearing_its_refusal_fails() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let store = secure(&root);
        let session = super::super::tests::record();
        let revision = &session.record.revision;
        store.compare(None, Some(&session.raw)).unwrap();
        // The marker and the lock already exist, so only removing the marker
        // needs the read-only directory's write permission.
        store.refuse(revision).unwrap();
        drop(store.lock().unwrap());
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let writable = fs::File::create(root.path().join("probe")).is_ok();
        let removed = store.remove(&session.raw, revision);
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).unwrap();
        if writable {
            // Permissions do not bind this user (root), so nothing failed.
            return;
        }
        assert_eq!(removed, Ok(()));
        assert!(store.read().unwrap().is_none());
        assert!(store.refused(revision).unwrap().is_some());
    }

    #[test]
    fn failed_removal_still_refuses_only_the_known_revision() {
        let root = tempfile::tempdir().unwrap();
        let store = SecureStore {
            account: "fixture".into(),
            root: root.path().into(),
            bundled: true,
            release: None,
        };
        let old = uuid::Uuid::new_v4().to_string();
        let newer = uuid::Uuid::new_v4().to_string();
        store.refuse(&newer).unwrap();
        let held = elsewhere(&store);
        assert_eq!(
            store.remove(b"known in-memory record", &old),
            Err("storage-busy")
        );
        assert_eq!(store.refused(&old).unwrap().as_deref(), Some(old.as_str()));
        assert_eq!(
            store.refused(&newer).unwrap().as_deref(),
            Some(newer.as_str())
        );
        drop(held);
        let inherited = {
            let transaction = store.lock().unwrap();
            transaction.0.try_clone().unwrap()
        };
        store.clear_refusal(&old).unwrap();
        // This root denies secure-store access instead of touching OS credentials.
        assert_eq!(
            store.remove(b"known in-memory record", &old),
            Err("storage-unavailable")
        );
        assert_eq!(store.refused(&old).unwrap().as_deref(), Some(old.as_str()));
        assert_eq!(
            store.refused(&newer).unwrap().as_deref(),
            Some(newer.as_str())
        );
        store.clear_refusal(&old).unwrap();
        assert!(store.refused(&old).unwrap().is_none());
        assert_eq!(
            store.refused(&newer).unwrap().as_deref(),
            Some(newer.as_str())
        );
        drop(inherited);
    }

    #[test]
    fn only_me_reads_buzz_apps_records_and_both_keep_their_own() {
        let account = "ab".repeat(32);
        for me in [false, true] {
            let store = SecureStore::open_as(account.clone(), me).unwrap();
            assert_eq!(store.root, root_for(me).unwrap());
            assert!(store.root.ends_with(format!(".{}", service_for(me))));
            assert_eq!(
                store.release,
                me.then(|| dirs::data_dir()
                    .unwrap()
                    .join(".xyz.block.buzz.desktop.federated-session"))
            );
        }
        // Plain debug never opens `me`'s copies, so it can't end Buzz.app's
        // sessions or forget what `me` retired.
        let services = [service_for(false), service_for(true), RELEASE_SERVICE];
        assert!(services
            .iter()
            .all(|one| services.iter().filter(|other| *other == one).count() == 1));
        assert_eq!(service(), service_for(false));
        assert_eq!(root().unwrap(), root_for(false).unwrap());
    }

    #[test]
    fn me_never_borrows_a_device_bound_session() {
        for bundled in [true, false] {
            let release = tempfile::tempdir().unwrap();
            let app = SecureStore {
                bundled,
                ..secure(&release)
            };
            let mut record: super::super::Record =
                serde_json::from_slice(&super::super::tests::record().raw).unwrap();
            record.version = 2;
            record.device_key = Some(format!("xyz.buzz.native-dpop.{}", uuid::Uuid::new_v4()));
            record.dpop_mode = Some(super::super::config::DpopMode::Software);
            let session = serde_json::to_vec(&record).unwrap();
            app.compare(None, Some(&session)).unwrap();
            if bundled {
                app.set_grant("cd", Some(b"app-grant")).unwrap();
            }
            let saved = item(&app, &app.account);
            let debug = tempfile::tempdir().unwrap();
            let me = SecureStore {
                bundled,
                release: Some(release.path().into()),
                ..secure(&debug)
            };
            // Its key is Buzz.app's, so `me` reads no session and signs in itself.
            assert_eq!(me.load().unwrap().0, None);
            assert!(me.release_holds(&record.revision));
            if bundled {
                assert_eq!(
                    me.grant("cd").unwrap().map(|raw| raw.to_vec()),
                    Some(b"app-grant".to_vec())
                );
            }
            let own = super::super::tests::record();
            me.compare(None, Some(&own.raw)).unwrap();
            assert_eq!(
                me.read().unwrap().map(|raw| raw.to_vec()),
                Some(own.raw.to_vec())
            );
            assert_eq!(item(&app, &app.account), saved);
        }
    }

    #[test]
    fn me_copies_buzz_apps_record_on_first_write_and_never_changes_it() {
        for bundled in [true, false] {
            me_reads_through(bundled);
        }
    }
    fn me_reads_through(bundled: bool) {
        let release = tempfile::tempdir().unwrap();
        let app = SecureStore {
            bundled,
            ..secure(&release)
        };
        let session = super::super::tests::record();
        let revision = session.record.revision.clone();
        let session = session.raw.to_vec();
        app.compare(None, Some(&session)).unwrap();
        app.set_grant("cd", Some(b"app-grant")).unwrap();
        let saved = item(&app, &app.account);
        let debug = tempfile::tempdir().unwrap();
        let me = SecureStore {
            bundled,
            release: Some(release.path().into()),
            ..secure(&debug)
        };

        // Reads come from Buzz.app's record until the first write.
        assert_eq!(
            me.load().unwrap().0.map(|raw| raw.to_vec()),
            Some(session.clone())
        );
        assert_eq!(
            me.grant("cd").unwrap().map(|raw| raw.to_vec()),
            Some(b"app-grant".to_vec())
        );
        assert_eq!(item(&me, &me.account), None);
        assert!(me.release_holds(&revision));

        // A first write that lands nothing keeps reading Buzz.app's.
        items::lost_write(debug.path());
        assert_eq!(
            me.set_grant("cd", Some(b"lost")),
            Err("storage-unavailable")
        );
        assert_eq!(
            me.grant("cd").unwrap().map(|raw| raw.to_vec()),
            Some(b"app-grant".to_vec())
        );
        assert_eq!(
            me.load().unwrap().0.map(|raw| raw.to_vec()),
            Some(session.clone())
        );
        // One that may have landed makes this copy its own.
        let landed = tempfile::tempdir().unwrap();
        let other = SecureStore {
            bundled,
            release: Some(release.path().into()),
            ..secure(&landed)
        };
        items::failed_write(landed.path());
        assert_eq!(
            other.set_grant("cd", Some(b"landed")),
            Err("storage-unavailable")
        );
        assert_eq!(
            other.grant("cd").unwrap().map(|raw| raw.to_vec()),
            Some(b"landed".to_vec())
        );

        // The first write copies the whole bundle here, without mixing.
        me.set_grant("ef", Some(b"me-grant")).unwrap();
        assert_eq!(item(&app, &app.account), saved);
        assert_eq!(
            me.read().unwrap().map(|raw| raw.to_vec()),
            Some(session.clone())
        );
        assert_eq!(
            me.grant("cd").unwrap().map(|raw| raw.to_vec()),
            Some(b"app-grant".to_vec())
        );
        assert_eq!(app.grant("ef").unwrap(), None);

        // Signing out empties this copy and never falls back to Buzz.app's.
        me.remove(&session, &revision).unwrap();
        me.set_grant("cd", None).unwrap();
        me.set_grant("ef", None).unwrap();
        assert_eq!(item(&me, &me.account), None);
        assert_eq!(me.load().unwrap().0, None);
        assert_eq!(me.grant("cd").unwrap(), None);
        assert_eq!(item(&app, "cd").is_some(), !bundled);
        assert!(me.release_holds(&revision));
        assert!(!me.release_holds(&uuid::Uuid::new_v4().to_string()));

        // Sign out of Buzz erases only this copy, and reads Buzz.app's again,
        // even after a sign-out here that left its refusal behind.
        me.refuse(&revision).unwrap();
        // Also one whose account has no record left, as a busy sign-out of a
        // borrowed session leaves, and a stray file that isn't a refusal.
        let orphan = debug
            .path()
            .join(format!("{}.{revision}.refused", "cd".repeat(32)));
        fs::write(&orphan, &revision).unwrap();
        let stray = debug.path().join(format!("stray.{revision}.refused"));
        fs::write(&stray, &revision).unwrap();
        remove_all(debug.path().into()).unwrap();
        assert_eq!(item(&app, &app.account), saved);
        assert!(release
            .path()
            .join(format!("{}.record", app.account))
            .exists());
        let (raw, refusal) = me.load().unwrap();
        assert_eq!(raw.map(|raw| raw.to_vec()), Some(session.clone()));
        assert_eq!(refusal, None);
        assert!(!orphan.exists());
        assert!(stray.exists());
    }

    #[test]
    fn me_keeps_reading_buzz_apps_record_until_a_save_and_honors_both_refusals() {
        let release = tempfile::tempdir().unwrap();
        let app = secure(&release);
        let session = super::super::tests::record();
        let revision = session.record.revision.clone();
        app.compare(None, Some(&session.raw)).unwrap();
        app.set_grant("cd", Some(b"app-grant")).unwrap();
        items::compare(release.path(), "gh", None, Some(b"old-grant")).unwrap();
        let debug = tempfile::tempdir().unwrap();
        let me = SecureStore {
            release: Some(release.path().into()),
            ..secure(&debug)
        };

        // A save that surely wrote nothing (here, a bundle the per-item
        // layout refuses) leaves Buzz.app's record the one read.
        let unbundled = SecureStore {
            bundled: false,
            ..me.item(&me.account)
        };
        assert_eq!(
            unbundled.compare(Some(&session.raw), None),
            Err("storage-corrupt")
        );
        let big = "a".repeat(MAX_BUNDLE);
        assert_eq!(
            me.set_grant("ij", Some(big.as_bytes())),
            Err("storage-unavailable")
        );
        assert!(me.borrowed().is_some());

        // A sign-out refused here before its save still holds.
        me.refuse(&revision).unwrap();
        assert_eq!(me.load().unwrap().1, Some(revision.clone()));
        me.clear_refusal(&revision).unwrap();
        assert_eq!(me.load().unwrap().1, None);

        // So does Buzz.app's refusal, and the first save keeps it.
        app.refuse(&revision).unwrap();
        assert_eq!(me.load().unwrap().1, Some(revision.clone()));
        // Deleting a grant Buzz.app keeps from before bundles saves this copy.
        me.set_grant("gh", None).unwrap();
        assert!(me.borrowed().is_none());
        assert_eq!(me.load().unwrap().1, Some(revision.clone()));
        assert_eq!(me.grant("gh").unwrap(), None);
        assert_eq!(item(&app, "gh"), Some(b"old-grant".to_vec()));
    }
}
