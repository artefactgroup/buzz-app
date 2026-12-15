//! Saved plugin credentials: one OS key store item per build, plugin home,
//! native location and signed-in identity, holding every credential that
//! identity saved there. The home ID is a hash of the plugin home's canonical
//! path, so copies of Buzz using one plugin home and one native location share
//! credentials, and any other copy never sees them. The OS store encrypts the
//! item; deleting it erases everything it held.
//!
//! The item's value is a versioned blob: a format byte, then one row per
//! credential. A row names its
//! credential only by hashes of the profile, plugin and slot, so nothing
//! readable about plugins or slots is kept even inside the item. A row counts
//! only while the slot's policy and the plugin's and slot's incarnations in
//! the profile's incarnation file still match what it was saved under (see
//! [`Profile`]). Plugin management changes only that file, so it never reads
//! or writes a key store item; a write drops, before sizing the item, every
//! row that management made stale for its profile's plugins and slots, and
//! the app drops them right after management ([`Vault::prune_all`]).
//!
//! Every write reads, changes and replaces the item under the key store's
//! per-account lock, so a crash leaves the old blob or the new one. Windows
//! limits an item to [`WINDOWS_CAPACITY`] bytes; a save that would exceed it
//! is [`Error::Full`].
//!
//! A sign-out is recorded beside the native app's own data, one record per
//! native location (see [`Custodian`]), and only that location's launches
//! finish it: no other copy can name its items.
use crate::secret_slots::SecretSlot;
use buzz_credential_store::Error as StoreError;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

const FORMAT: u8 = 2;
/// The format byte.
const HEADER: usize = 1;
/// A row's profile, salt, scope, slot and policy tags, plugin and slot
/// incarnations and value length.
const ROW: usize = 8 + 8 + 8 + 8 + 16 + 8 + 8 + 2;
/// Sign-out records name the cleanup they owe. Version 1 was never released and
/// is refused like any other unknown version.
const INTENT_VERSION: u32 = 2;
const MAX_INTENT: u64 = 64 * 1024;
/// The record of deletions finished sign-outs still owe; bounded like a
/// sign-out record.
const LEFT_VERSION: u32 = 1;
const MAX_LEFT: usize = 64;
const MAX_VALUE: usize = 512;
/// The most bytes Windows Credential Manager keeps in one item.
pub const WINDOWS_CAPACITY: usize = 2560;
const NAMESPACE: &[u8] = b"buzz.plugin-vault.namespace.v1";
const HOME: &[u8] = b"buzz.plugin-vault.home.v1";
const NATIVE: &[u8] = b"buzz.plugin-vault.native.v1";
const TAG: &[u8] = b"buzz.plugin-vault.row.v2";
/// The incarnation file, beside a profile's `registry.json`, which older
/// builds reject any unknown field in.
const INCARNATIONS: &str = "credential-incarnations.json";
const INCARNATIONS_VERSION: u32 = 1;
const MAX_INCARNATIONS: u64 = 1 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Build {
    Release,
    Debug,
}
impl Build {
    pub fn current() -> Self {
        if cfg!(debug_assertions) {
            Self::Debug
        } else {
            Self::Release
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Release => "release",
            Self::Debug => "debug",
        }
    }
    /// The OS key store service holding this build's items.
    pub fn service(self) -> &'static str {
        match self {
            Self::Release => "xyz.block.buzz.desktop.plugin-vault",
            Self::Debug => "xyz.block.buzz.desktop.plugin-vault.debug",
        }
    }
}

/// The OS key store account of `viewer`'s item for the plugin home `home`
/// (its home ID) at the native location `native` (its ID).
pub fn account(home: &str, native: &str, viewer: &str) -> String {
    format!("{}{viewer}", prefix(home, native))
}
/// What every account of one plugin home and native location starts with.
fn prefix(home: &str, native: &str) -> String {
    format!("v2.{home}.{native}.")
}

/// Sanitized outcomes; none carries a credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// A sign-out is pending; custody resumes once it finishes.
    SigningOut,
    /// A sign-out finished after this process admitted custody.
    Stale,
    /// A finished sign-out couldn't delete this identity's credentials. They
    /// stay unavailable until a launch or a reset deletes them.
    Owed,
    /// No credential is saved for this slot and policy.
    Missing,
    /// Saved credentials can't be read: the item is malformed. Reset clears it.
    Unreadable,
    /// The OS key store refused or failed.
    Store(StoreError),
    /// A file or name has an unexpected shape, size or value.
    Invalid(&'static str),
    /// Credentials are 1–512 visible ASCII bytes.
    Value,
    /// This identity's item can't hold another credential.
    Full,
    /// The saved credentials changed after the form was opened.
    Changed,
    /// The form closed or stopped being current before saving.
    Closed,
    Io(String),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SigningOut => f.write_str(
                "Buzz is signing out; saved plugin credentials are unavailable until it finishes",
            ),
            Self::Stale => f.write_str("Buzz signed out in another window; restart Buzz"),
            Self::Owed => f.write_str(
                "Saved plugin credentials from an earlier sign-out couldn't be removed yet; \
                 reopen Buzz to try again",
            ),
            Self::Missing => f.write_str("No credential is saved"),
            Self::Unreadable => {
                f.write_str("The saved credential can't be read; reset saved plugin credentials")
            }
            // Public text stays fixed: OS store and file errors can name
            // paths or accounts. Debug keeps the detail for local logs.
            Self::Store(_) => f.write_str("Secure storage failed; try again"),
            Self::Invalid(what) => write!(f, "Saved plugin credentials are unreadable: {what}"),
            Self::Value => f.write_str("A credential must be 1–512 visible ASCII characters"),
            Self::Full => f.write_str(
                "Saved plugin credential storage is full; clear a credential to save another",
            ),
            Self::Changed => f.write_str("Saved credentials changed; open the form again"),
            Self::Closed => f.write_str("The form closed before saving; nothing changed"),
            Self::Io(_) => {
                f.write_str("Saved plugin credentials couldn't be read or written; try again")
            }
        }
    }
}
impl From<Error> for String {
    fn from(error: Error) -> Self {
        error.to_string()
    }
}
impl From<StoreError> for Error {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}
pub type Result<T> = std::result::Result<T, Error>;
fn io(error: std::io::Error) -> Error {
    Error::Io(error.to_string())
}

/// Given an item's saved bytes, `None` when there is none, and a write that
/// replaces them, changes the item; not writing leaves it as it is.
pub type Change<'a> =
    &'a mut dyn FnMut(Option<&[u8]>, buzz_credential_store::Write<'_>) -> Result<()>;

/// The OS key store, by account under one build's service.
pub trait Keys: Send + Sync {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError>;
    /// Read, change and write one item under its lock.
    fn update(&self, account: &str, change: Change<'_>) -> Result<()>;
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError>;
    /// The accounts that start with `prefix`, found without reading a value.
    fn list(&self, prefix: &str) -> std::result::Result<Vec<String>, StoreError>;
    /// The most bytes one item can hold, if the store limits it.
    fn capacity(&self) -> Option<usize>;
}

/// This OS account's key store.
pub struct OsKeys(pub Build);
impl Keys for OsKeys {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError> {
        buzz_credential_store::read_secret(self.0.service(), account)
    }
    fn update(&self, account: &str, change: Change<'_>) -> Result<()> {
        buzz_credential_store::update_secret(self.0.service(), account, change)
    }
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError> {
        buzz_credential_store::delete(self.0.service(), account)
    }
    fn list(&self, prefix: &str) -> std::result::Result<Vec<String>, StoreError> {
        buzz_credential_store::list(self.0.service(), prefix)
    }
    fn capacity(&self) -> Option<usize> {
        cfg!(windows).then_some(WINDOWS_CAPACITY)
    }
}

/// The profile namespace: a hash of the plugin home and profile name, so
/// profiles keep separate credentials in one identity's item.
pub fn namespace(home: &Path, profile: &str) -> Result<String> {
    crate::valid_id(profile).map_err(|_| Error::Invalid("profile"))?;
    let path = canonical(home)?;
    Ok(hex(&digest(&[
        NAMESPACE,
        &path_bytes(&path),
        profile.as_bytes(),
    ])))
}

/// The plugin home's ID: a hash of its canonical path, naming its items.
pub fn home_id(home: &Path) -> Result<String> {
    Ok(hex(&digest(&[HOME, &path_bytes(&canonical(home)?)])))
}

// Persisted identities must distinguish native names even when they aren't Unicode.
fn path_bytes(path: &OsStr) -> Vec<u8> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        path.as_bytes().to_vec()
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        path.encode_wide().flat_map(u16::to_le_bytes).collect()
    }
}

/// `path` with every link resolved. A folder not created yet resolves through
/// its deepest existing one, as it will once created.
fn canonical(path: &Path) -> Result<OsString> {
    let mut existing = path.to_path_buf();
    let mut rest = Vec::new();
    let canonical = loop {
        match existing.canonicalize() {
            Ok(path) => break path,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let name = existing
                    .file_name()
                    .ok_or(Error::Invalid("folder"))?
                    .to_owned();
                rest.push(name);
                existing = existing
                    .parent()
                    .ok_or(Error::Invalid("folder"))?
                    .to_path_buf();
            }
            Err(error) => return Err(io(error)),
        }
    };
    Ok(rest
        .iter()
        .rev()
        .fold(canonical, |path, name| path.join(name))
        .into_os_string())
}

/// Credentials are 1–512 visible ASCII bytes.
pub fn valid_value(value: &[u8]) -> bool {
    (1..=MAX_VALUE).contains(&value.len()) && value.iter().all(u8::is_ascii_graphic)
}

pub fn valid_viewer(viewer: &str) -> bool {
    valid_hash(viewer)
}

fn valid_service(service: &str) -> bool {
    (1..=255).contains(&service.len())
        && service
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn native_id(data: &OsStr, service: &str, build: Build) -> String {
    hex(&digest(&[
        NATIVE,
        &path_bytes(data),
        service.as_bytes(),
        build.name().as_bytes(),
    ]))
}

/// A native location: the folder holding its apps' data folders, its human
/// key service and its build. Every app identifier there shares one sign-out
/// record beside their data, `.<service>.plugin-sign-out.<build>.json`,
/// the only record that commits a sign-out, and one count of the sign-outs
/// that finished.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Custodian {
    data: OsString,
    service: String,
    build: Build,
    id: String,
}
impl Custodian {
    pub fn new(data: &Path, service: &str, build: Build) -> Result<Self> {
        if !valid_service(service) {
            return Err(Error::Invalid("key service"));
        }
        let data = canonical(data)?;
        Ok(Self {
            id: native_id(&data, service, build),
            data,
            service: service.into(),
            build,
        })
    }
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn build(&self) -> Build {
        self.build
    }
    fn name(&self) -> String {
        format!(
            ".{}.plugin-sign-out.{}.json",
            self.service,
            self.build.name()
        )
    }
    /// The sign-out record's path.
    pub fn slot(&self) -> PathBuf {
        Path::new(&self.data).join(self.name())
    }
    fn custody_file(&self) -> PathBuf {
        Path::new(&self.data).join(format!(
            ".{}.plugin-sign-outs-finished.{}",
            self.service,
            self.build.name()
        ))
    }

    /// The pending sign-out, if any. Malformed, oversized, a link or writable
    /// by another account is `Some(None)`, never absence; failing to read it
    /// is an error.
    pub fn pending(&self) -> Result<Option<Option<Intent>>> {
        let file = match open_nofollow(&self.slot(), false, false) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) if error.raw_os_error() == Some(libc_eloop()) => return Ok(Some(None)),
            other => other.map_err(io)?,
        };
        let private = private(&file.metadata().map_err(io)?);
        let bytes = match read_bounded(file, MAX_INTENT) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::FileTooLarge => return Ok(Some(None)),
            Err(error) => return Err(io(error)),
        };
        Ok(Some(
            serde_json::from_slice::<Intent>(&bytes)
                .ok()
                .filter(|intent| private && intent.valid()),
        ))
    }

    /// Durably record a sign-out, never replacing one: `false` when one is
    /// already recorded. The caller holds the native locks alone.
    pub fn commit(&self, intent: &Intent) -> Result<bool> {
        if !intent.valid() {
            return Err(Error::Invalid("sign-out"));
        }
        let bytes = serde_json::to_vec(intent).map_err(|e| Error::Io(e.to_string()))?;
        if bytes.len() as u64 > MAX_INTENT {
            return Err(Error::Invalid("sign-out size"));
        }
        publish_new(
            Path::new(&self.data),
            &self.name(),
            &format!("{}.", self.name()),
            &bytes,
        )
    }

    /// Remove the sign-out record, last, after everything it owed is done.
    pub fn retire(&self) -> Result<()> {
        #[cfg(test)]
        tests::fault(tests::Point::Retire)?;
        match fs::remove_file(self.slot()) {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            other => other.map_err(io)?,
        }
        sync_dir(Path::new(&self.data)).map_err(io)
    }

    /// How many sign-outs at this native location have finished. A credential
    /// operation compares it with the count its native app started with: a
    /// change means its identity was signed out meanwhile.
    pub fn custody(&self) -> Result<u64> {
        match fs::symlink_metadata(self.custody_file()) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(0),
            Err(error) => Err(io(error)),
            Ok(meta) if meta.is_file() => Ok(meta.len()),
            Ok(_) => Err(Error::Invalid("the sign-out count is not a file")),
        }
    }

    /// Record that a sign-out here finished. Repeating it on a retry is harmless.
    pub fn advance_custody(&self) -> Result<()> {
        #[cfg(test)]
        tests::fault(tests::Point::Custody)?;
        let mut file = open_nofollow(&self.custody_file(), true, true).map_err(io)?;
        file.seek(SeekFrom::End(0))
            .and_then(|_| file.write_all(b"."))
            .and_then(|()| file.sync_all())
            .map_err(io)?;
        sync_dir(Path::new(&self.data)).map_err(io)
    }

    /// Delete `viewer`'s item for the plugin home `home` here, leaving every
    /// other identity's alone. Runs while this native location's apps are
    /// held off by the sign-out's locks.
    pub fn retire_owner(&self, keys: &dyn Keys, home: &str, viewer: &str) -> Result<()> {
        if !valid_hash(home) || !valid_viewer(viewer) {
            return Err(Error::Invalid("identity"));
        }
        match keys.delete(&account(home, &self.id, viewer)) {
            Ok(()) | Err(StoreError::Absent) => Ok(()),
            Err(error) => Err(Error::Store(error)),
        }
    }

    /// Delete every identity's item here, under every plugin home, found by
    /// name: an erase covers what was saved while another plugin home was in
    /// use. Continues past a failure and returns the first; some identities
    /// may be erased.
    pub fn remove_all(&self, keys: &dyn Keys) -> Result<()> {
        let mut outcome = Ok(());
        for found in keys.list("v2.")? {
            let mut parts = found.split('.').skip(1);
            let (Some(home), Some(native), Some(viewer), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if native != self.id || !valid_hash(home) || !valid_viewer(viewer) {
                continue;
            }
            let result = self.retire_owner(keys, home, viewer);
            if outcome.is_ok() {
                outcome = result;
            }
        }
        outcome
    }

    fn left_file(&self) -> PathBuf {
        Path::new(&self.data).join(format!(
            ".{}.plugin-credentials-left.{}.json",
            self.service,
            self.build.name()
        ))
    }

    /// What finished sign-outs here still owe. A record that is malformed,
    /// oversized, a link or writable by another account is an error, never
    /// nothing owed.
    fn left(&self) -> Result<Vec<Leftover>> {
        let invalid = Error::Invalid("owed credential cleanup");
        let file = match open_nofollow(&self.left_file(), false, false) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            other => other.map_err(io)?,
        };
        let private = private(&file.metadata().map_err(io)?);
        let bytes = match read_bounded(file, MAX_INTENT) {
            Err(error) if error.kind() == ErrorKind::FileTooLarge => return Err(invalid),
            other => other.map_err(io)?,
        };
        serde_json::from_slice::<Left>(&bytes)
            .ok()
            .filter(|owed| {
                private && owed.version == LEFT_VERSION && owed.left.iter().all(Leftover::valid)
            })
            .map(|owed| owed.left)
            .ok_or(invalid)
    }

    /// Replace the record, or remove it once nothing is owed.
    fn write_left(&self, left: &[Leftover]) -> Result<()> {
        let dir = Path::new(&self.data);
        if left.is_empty() {
            match fs::remove_file(self.left_file()) {
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                other => other.map_err(io)?,
            }
            return sync_dir(dir).map_err(io);
        }
        let bytes = serde_json::to_vec(&Left {
            version: LEFT_VERSION,
            left: left.to_vec(),
        })
        .map_err(|e| Error::Io(e.to_string()))?;
        let mut temp = tempfile::Builder::new()
            .prefix(".plugin-credentials-left.")
            .suffix(".tmp")
            .tempfile_in(dir)
            .map_err(io)?;
        temp.write_all(&bytes)
            .and_then(|()| temp.as_file().sync_all())
            .map_err(io)?;
        temp.persist(self.left_file()).map_err(|e| io(e.error))?;
        sync_dir(dir).map_err(io)
    }

    /// Held while the record is read, acted on and replaced, so a copy never
    /// deletes for an entry another copy has already settled. Never waits.
    #[allow(clippy::incompatible_msrv)] // `File` locking.
    fn left_lock(&self) -> Result<LeftLock> {
        let mut path = self.left_file().into_os_string();
        path.push(".lock");
        let lock = open_nofollow(Path::new(&path), true, true).map_err(io)?;
        lock.try_lock()
            .map_err(|_| Error::Io("owed credential cleanup is busy".into()))?;
        Ok(LeftLock(lock))
    }

    /// Durably record that `leftover` couldn't be deleted. Until
    /// [`Self::settle`] deletes it, [`Vault`] refuses the identities it
    /// covers, so nothing is saved that a later retry would delete.
    pub fn owe(&self, leftover: Leftover) -> Result<()> {
        if !leftover.valid() {
            return Err(Error::Invalid("owed credential cleanup"));
        }
        let _lock = self.left_lock()?;
        let mut left = self.left()?;
        if left.contains(&leftover) {
            return Ok(());
        }
        if left.len() >= MAX_LEFT {
            return Err(Error::Invalid("owed credential cleanup"));
        }
        left.push(leftover);
        self.write_left(&left)
    }

    /// Retry every owed deletion, keeping those that still fail: whether any
    /// remain. Takes no lock and touches no key when nothing is owed.
    pub fn settle(&self, keys: &dyn Keys) -> Result<bool> {
        if self.left()?.is_empty() {
            return Ok(false);
        }
        let _lock = self.left_lock()?;
        let owed = self.left()?;
        let remaining: Vec<Leftover> = owed
            .iter()
            .filter(|leftover| {
                match &leftover.owner {
                    Some(owner) => self.retire_owner(keys, &leftover.home, owner),
                    None => self.remove_all(keys),
                }
                .is_err()
            })
            .cloned()
            .collect();
        if remaining.len() != owed.len() {
            self.write_left(&remaining)?;
        }
        Ok(!remaining.is_empty())
    }

    /// Whether a finished sign-out still owes deleting `viewer`'s item for
    /// the plugin home `home` here.
    fn owes(&self, home: &str, viewer: &str) -> Result<bool> {
        Ok(self
            .left()?
            .iter()
            .any(|leftover| leftover.covers(home, viewer)))
    }
}

/// Unlocks when dropped, not when its file closes: a process started
/// meanwhile shares the open file and would keep the lock until it runs.
struct LeftLock(File);
impl Drop for LeftLock {
    #[allow(clippy::incompatible_msrv)] // `File` locking.
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

/// Credentials a finished sign-out couldn't delete: one identity's item for a
/// plugin home at this native location, or, when `owner` is none, every
/// identity's under every plugin home here; `home` is then the erase's own.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Leftover {
    pub home: String,
    pub owner: Option<String>,
}
impl Leftover {
    fn valid(&self) -> bool {
        valid_hash(&self.home) && self.owner.as_deref().is_none_or(valid_viewer)
    }
    fn covers(&self, home: &str, viewer: &str) -> bool {
        self.owner
            .as_deref()
            .is_none_or(|owner| self.home == home && owner == viewer)
    }
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Left {
    version: u32,
    left: Vec<Leftover>,
}

#[cfg(unix)]
fn libc_eloop() -> i32 {
    libc::ELOOP
}
#[cfg(not(unix))]
fn libc_eloop() -> i32 {
    -1
}

/// A sign-out in progress.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Intent {
    pub version: u32,
    pub wipe: bool,
    pub remove_agents: bool,
    /// The signed-in identity when sign-out began, or none if there was none.
    pub owner: Option<String>,
    /// The app identifier it began under.
    pub identifier: String,
    /// The plugin home this native location's app used, if it could be
    /// found. Its items here are removed.
    pub home: Option<String>,
    /// The cleanup it owes, recorded and interpreted by the native app, so any
    /// compatible launch can finish it.
    pub cleanup: Cleanup,
}
impl Intent {
    pub fn new(
        wipe: bool,
        remove_agents: bool,
        owner: Option<String>,
        identifier: String,
        home: Option<String>,
        cleanup: Cleanup,
    ) -> Self {
        Self {
            version: INTENT_VERSION,
            wipe,
            remove_agents,
            owner,
            identifier,
            home,
            cleanup,
        }
    }
    fn valid(&self) -> bool {
        self.version == INTENT_VERSION
            && self.owner.as_deref().is_none_or(valid_viewer)
            && self.home.as_deref().is_none_or(valid_hash)
            && (1..=255).contains(&self.identifier.len())
    }
}

/// A sign-out's cleanup, kept as the exact JSON the native app wrote. This
/// crate bounds it with the record; only the native app gives it meaning.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Cleanup(Box<RawValue>);
impl Cleanup {
    pub fn new(value: &impl Serialize) -> Result<Self> {
        serde_json::value::to_raw_value(value)
            .map(Self)
            .map_err(|e| Error::Io(e.to_string()))
    }
    pub fn json(&self) -> &str {
        self.0.get()
    }
}
impl PartialEq for Cleanup {
    fn eq(&self, other: &Self) -> bool {
        self.json() == other.json()
    }
}
impl Eq for Cleanup {}

/// The `(slot, policy hash)` pairs a manifest's slots authorize.
pub fn policies(slots: &[SecretSlot]) -> Vec<(String, String)> {
    slots
        .iter()
        .map(|slot| (slot.id.clone(), slot.policy_hash()))
        .collect()
}

/// One slot's saved row as a form saw it: what a later save of that slot
/// must still find. Other rows may change freely.
#[derive(Clone, PartialEq, Eq)]
pub struct Fingerprint(Seen);
/// The digest covers the value, so it is never printed.
impl std::fmt::Debug for Fingerprint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Fingerprint(..)")
    }
}
#[derive(Clone, PartialEq, Eq)]
enum Seen {
    /// The row's key and value; `None` when it has none.
    Row(Option<[u8; 32]>),
    /// Couldn't be read; never matches.
    Unknown,
}
impl Fingerprint {
    fn of(rows: &[(Key, Zeroizing<Vec<u8>>)], key: &Key) -> Self {
        Self(Seen::Row(
            rows.iter()
                .find(|(k, _)| k.scope == key.scope && k.slot == key.slot)
                .map(|(k, value)| {
                    digest(&[
                        &k.profile,
                        &k.salt,
                        &k.scope,
                        &k.slot,
                        &k.policy,
                        &k.incarnation.to_be_bytes(),
                        &k.slot_incarnation.to_be_bytes(),
                        value,
                    ])
                }),
        ))
    }
    fn admits(&self, now: &Self) -> bool {
        self.0 != Seen::Unknown && self == now
    }
}

/// What a slot holds, for display; never the credential.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SlotState {
    Saved,
    Missing,
    Unreadable,
}

/// The last step of a write: given the key store write that publishes it,
/// decides whether it happens and runs it, returning its result. Whatever it
/// holds while running the write orders the write against everything else
/// that takes it. It runs after the item's locked read, never across a
/// prompt to read it. Refusing leaves the item as it was.
pub type Gate<'a> = &'a mut dyn FnMut(&mut dyn FnMut() -> Result<()>) -> Result<()>;

/// One plugin profile's credentials: its namespace and its incarnation file,
/// `credential-incarnations.json` beside its registry. The file holds a
/// random salt for the profile and, per plugin, an incarnation and each
/// slot's incarnation and last authorized policy. A saved row matches only
/// the incarnations it was saved under, so management forgets a plugin's
/// credentials by changing the file. Deleting the file forgets every one.
#[derive(Clone, Debug)]
pub struct Profile {
    namespace: String,
    file: PathBuf,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Incarnations {
    version: u32,
    salt: String,
    plugins: BTreeMap<String, PluginIncarnation>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginIncarnation {
    incarnation: u64,
    slots: BTreeMap<String, SlotIncarnation>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SlotIncarnation {
    /// `""` once the slot is no longer declared.
    policy: String,
    incarnation: u64,
}
impl Incarnations {
    fn fresh() -> Result<Self> {
        let mut salt = [0; 16];
        random(&mut salt)?;
        Ok(Self {
            version: INCARNATIONS_VERSION,
            salt: hex(&salt),
            plugins: BTreeMap::new(),
        })
    }
    fn valid(&self) -> bool {
        self.version == INCARNATIONS_VERSION
            && self.salt.len() == 32
            && self
                .salt
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            // A counter at its maximum can't be moved again.
            && self.plugins.iter().all(|(id, plugin)| {
                crate::valid_id(id).is_ok()
                    && plugin.incarnation < u64::MAX
                    && plugin.slots.iter().all(|(slot, record)| {
                        crate::valid_id(slot).is_ok() && record.incarnation < u64::MAX
                    })
            })
    }
    fn authorize(&mut self, plugin: &str, slots: &[(String, String)]) {
        let recorded = &mut self.plugins.entry(plugin.into()).or_default().slots;
        for (slot, policy) in slots {
            let record = recorded.entry(slot.clone()).or_default();
            if record.policy != *policy {
                record.policy.clone_from(policy);
                record.incarnation += 1;
            }
        }
        for (slot, record) in recorded.iter_mut() {
            if !record.policy.is_empty() && !slots.iter().any(|(declared, _)| declared == slot) {
                record.policy.clear();
                record.incarnation += 1;
            }
        }
    }
}
impl Profile {
    /// The profile `profile` of the plugin home `home`, whose folder is `dir`.
    pub fn new(home: &Path, profile: &str, dir: &Path) -> Result<Self> {
        Ok(Self {
            namespace: namespace(home, profile)?,
            file: dir.join(INCARNATIONS),
        })
    }
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// Forget every saved credential of `plugin` in this profile, or of every
    /// plugin when `None`. The caller holds the profile's registry lock.
    pub fn forget(&self, plugin: Option<&str>) -> Result<()> {
        let mut file = match (plugin, self.read()) {
            (Some(_), Ok(Some(file))) => file,
            // A file that can't be used forgets everything, which is safe.
            (None, _) | (_, Ok(None) | Err(Error::Invalid(_))) => Incarnations::fresh()?,
            (_, Err(error)) => return Err(error),
        };
        if let Some(plugin) = plugin {
            file.plugins.entry(plugin.into()).or_default().incarnation += 1;
        }
        self.write(&file)
    }

    /// Record the slots `plugin` declares now, as [`policies`] lists them,
    /// forgetting the credential of every slot whose policy changed or went
    /// away since the last time. So returning to an earlier policy never
    /// brings back a credential saved under it. The caller holds the
    /// profile's registry lock.
    pub fn authorize(&self, plugin: &str, slots: &[(String, String)]) -> Result<()> {
        self.record(|file| file.authorize(plugin, slots)).map(drop)
    }

    /// [`Self::authorize`] for each of `plugins` that declares a slot or has
    /// one recorded, in one write. For plugins that start enabled without a
    /// management action, checked on every catalog read. Returns whether
    /// anything changed.
    pub fn authorize_declared(&self, plugins: &[(String, Vec<(String, String)>)]) -> Result<bool> {
        self.record(|file| {
            for (plugin, slots) in plugins {
                let recorded = |p: &PluginIncarnation| !p.slots.is_empty();
                if !slots.is_empty() || file.plugins.get(plugin).is_some_and(recorded) {
                    file.authorize(plugin, slots);
                }
            }
        })
    }

    /// Change the file, starting one that isn't there or can't be used
    /// afresh, and write it if it changed. Returns whether it did.
    fn record(&self, change: impl FnOnce(&mut Incarnations)) -> Result<bool> {
        let mut file = match self.read() {
            Ok(Some(file)) => file,
            Ok(None) | Err(Error::Invalid(_)) => Incarnations::fresh()?,
            Err(error) => return Err(error),
        };
        let before = file.clone();
        change(&mut file);
        if file == before {
            return Ok(false);
        }
        self.write(&file).map(|()| true)
    }

    /// The file; `None` when it isn't there. One that can't be used is
    /// [`Error::Invalid`].
    fn read(&self) -> Result<Option<Incarnations>> {
        let file = match open_nofollow(&self.file, false, false) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            other => other.map_err(io)?,
        };
        if !private(&file.metadata().map_err(io)?) {
            return Err(Error::Invalid("credential incarnations"));
        }
        let bytes = match read_bounded(file, MAX_INCARNATIONS) {
            Err(error) if error.kind() == ErrorKind::FileTooLarge => {
                return Err(Error::Invalid("credential incarnations"))
            }
            other => other.map_err(io)?,
        };
        serde_json::from_slice::<Incarnations>(&bytes)
            .ok()
            .filter(Incarnations::valid)
            .map(Some)
            .ok_or(Error::Invalid("credential incarnations"))
    }

    /// The file, made when it isn't there yet. Never replaces one: management
    /// may have written it meanwhile.
    fn current(&self) -> Result<Incarnations> {
        if let Some(file) = self.read()? {
            return Ok(file);
        }
        let bytes =
            serde_json::to_vec(&Incarnations::fresh()?).map_err(|e| Error::Io(e.to_string()))?;
        let dir = self.file.parent().ok_or(Error::Invalid("profile"))?;
        fs::create_dir_all(dir).map_err(io)?;
        publish_new(dir, INCARNATIONS, ".credential-incarnations.", &bytes)?;
        self.read()?
            .ok_or(Error::Invalid("credential incarnations"))
    }

    fn write(&self, file: &Incarnations) -> Result<()> {
        let bytes = serde_json::to_vec(file).map_err(|e| Error::Io(e.to_string()))?;
        let dir = self.file.parent().ok_or(Error::Invalid("profile"))?;
        fs::create_dir_all(dir).map_err(io)?;
        let mut temp = tempfile::Builder::new()
            .prefix(".credential-incarnations.")
            .suffix(".tmp")
            .tempfile_in(dir)
            .map_err(io)?;
        temp.write_all(&bytes)
            .and_then(|()| temp.as_file().sync_all())
            .map_err(io)?;
        temp.persist(&self.file).map_err(|e| io(e.error))?;
        sync_dir(dir).map_err(io)
    }

    /// The tags and incarnation a row of `plugin`'s `slot` carries now.
    fn key(&self, file: &Incarnations, plugin: &str, slot: &SecretSlot) -> Key {
        let recorded = file.plugins.get(plugin);
        Key {
            profile: self.tag(),
            salt: self.salt(file),
            scope: self.scope(file, plugin),
            slot: self.slot(file, plugin, &slot.id),
            policy: tag(&[
                b"policy",
                self.namespace.as_bytes(),
                file.salt.as_bytes(),
                plugin.as_bytes(),
                slot.id.as_bytes(),
                slot.policy_hash().as_bytes(),
            ]),
            incarnation: recorded.map_or(0, |p| p.incarnation),
            slot_incarnation: recorded
                .and_then(|p| p.slots.get(&slot.id))
                .map_or(0, |s| s.incarnation),
        }
    }
    /// Whether a write drops a row with `key`: this profile saved it under an
    /// earlier salt, or under an earlier incarnation of its plugin or slot.
    /// Only ever older than `file`, so a row saved under a newer file stays.
    fn forgets(&self, file: &Incarnations) -> impl Fn(&Key) -> bool {
        let (own, salt) = (self.tag(), self.salt(file));
        // Each plugin's scope tag with its incarnation, and each slot's tag
        // with its own.
        let mut plugins = BTreeMap::new();
        let mut slots = BTreeMap::new();
        for (id, plugin) in &file.plugins {
            let scope = self.scope(file, id);
            plugins.insert(scope, plugin.incarnation);
            for (slot, record) in &plugin.slots {
                slots.insert((scope, self.slot(file, id, slot)), record.incarnation);
            }
        }
        move |key| {
            (key.profile == own && key.salt != salt)
                || plugins
                    .get(&key.scope)
                    .is_some_and(|incarnation| key.incarnation < *incarnation)
                || slots
                    .get(&(key.scope, key.slot))
                    .is_some_and(|incarnation| key.slot_incarnation < *incarnation)
        }
    }
    fn tag(&self) -> [u8; 8] {
        tag(&[b"profile", self.namespace.as_bytes()])
    }
    fn salt(&self, file: &Incarnations) -> [u8; 8] {
        tag(&[b"salt", self.namespace.as_bytes(), file.salt.as_bytes()])
    }
    fn slot(&self, file: &Incarnations, plugin: &str, slot: &str) -> [u8; 8] {
        tag(&[
            b"slot",
            self.namespace.as_bytes(),
            file.salt.as_bytes(),
            plugin.as_bytes(),
            slot.as_bytes(),
        ])
    }
    fn scope(&self, file: &Incarnations, plugin: &str) -> [u8; 8] {
        tag(&[
            b"scope",
            self.namespace.as_bytes(),
            file.salt.as_bytes(),
            plugin.as_bytes(),
        ])
    }
}

/// A row's identity: `scope` and `slot` name it, and it counts only while
/// `policy` and both incarnations are current. `profile` and `salt` let a
/// write drop the rows its profile saved under an earlier salt.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Key {
    profile: [u8; 8],
    salt: [u8; 8],
    scope: [u8; 8],
    slot: [u8; 8],
    /// Salted and wide: a publisher choosing two policies can't make one
    /// match the other's row.
    policy: [u8; 16],
    incarnation: u64,
    slot_incarnation: u64,
}
fn tag<const N: usize>(parts: &[&[u8]]) -> [u8; N] {
    let mut all = vec![TAG];
    all.extend_from_slice(parts);
    digest(&all)[..N]
        .try_into()
        .expect("a tag is shorter than a digest")
}

/// One identity's item.
#[derive(Default)]
struct Blob {
    rows: Vec<(Key, Zeroizing<Vec<u8>>)>,
}
impl Blob {
    /// Any unexpected shape is [`Error::Unreadable`].
    fn decode(bytes: &[u8]) -> Result<Self> {
        let unreadable = Error::Unreadable;
        if bytes.len() < HEADER || bytes[0] != FORMAT {
            return Err(unreadable);
        }
        let mut rest = &bytes[HEADER..];
        let mut rows: Vec<(Key, Zeroizing<Vec<u8>>)> = Vec::new();
        while !rest.is_empty() {
            if rest.len() < ROW {
                return Err(unreadable);
            }
            let field = |at: usize| -> [u8; 8] { rest[at..at + 8].try_into().expect("8 bytes") };
            let key = Key {
                profile: field(0),
                salt: field(8),
                scope: field(16),
                slot: field(24),
                policy: rest[32..48].try_into().expect("16 bytes"),
                incarnation: u64::from_be_bytes(field(48)),
                slot_incarnation: u64::from_be_bytes(field(56)),
            };
            let len = u16::from_be_bytes([rest[64], rest[65]]) as usize;
            let value = rest.get(ROW..ROW + len).ok_or(Error::Unreadable)?;
            if !valid_value(value)
                || rows
                    .iter()
                    .any(|(k, _)| k.scope == key.scope && k.slot == key.slot)
            {
                return Err(unreadable);
            }
            rows.push((key, Zeroizing::new(value.to_vec())));
            rest = &rest[ROW + len..];
        }
        Ok(Self { rows })
    }
    fn encode(&self) -> Zeroizing<Vec<u8>> {
        let mut out = Zeroizing::new(Vec::with_capacity(
            HEADER + self.rows.iter().map(|(_, v)| ROW + v.len()).sum::<usize>(),
        ));
        out.push(FORMAT);
        for (key, value) in &self.rows {
            out.extend_from_slice(&key.profile);
            out.extend_from_slice(&key.salt);
            out.extend_from_slice(&key.scope);
            out.extend_from_slice(&key.slot);
            out.extend_from_slice(&key.policy);
            out.extend_from_slice(&key.incarnation.to_be_bytes());
            out.extend_from_slice(&key.slot_incarnation.to_be_bytes());
            out.extend_from_slice(&(value.len() as u16).to_be_bytes());
            out.extend_from_slice(value);
        }
        out
    }
}

/// One native app's credential custody for one plugin home: the native
/// location it runs at, its key store and the sign-out count its native app
/// started with. That baseline is fixed when the app starts, never read again
/// here: a later count differs only after a sign-out here.
pub struct Vault {
    home: String,
    custodian: Custodian,
    keys: Arc<dyn Keys>,
    custody: u64,
}
impl Vault {
    /// `home` is the plugin home's ID.
    pub fn open(home: String, custodian: Custodian, keys: Arc<dyn Keys>, custody: u64) -> Self {
        Self {
            home,
            custodian,
            keys,
            custody,
        }
    }
    pub fn custodian(&self) -> &Custodian {
        &self.custodian
    }

    /// `viewer`'s item, refusing as [`Self::check`] does, or while a finished
    /// sign-out still owes deleting it.
    fn admit(&self, viewer: &str) -> Result<String> {
        let account = self.item(viewer)?;
        if self.custodian.owes(&self.home, viewer)? {
            return Err(Error::Owed);
        }
        Ok(account)
    }
    /// [`Self::admit`], whatever a finished sign-out still owes.
    fn item(&self, viewer: &str) -> Result<String> {
        if !valid_hash(&self.home) {
            return Err(Error::Invalid("plugin home"));
        }
        if !valid_viewer(viewer) {
            return Err(Error::Invalid("identity"));
        }
        self.check()?;
        Ok(account(&self.home, &self.custodian.id, viewer))
    }
    /// Refuses while a sign-out is pending here or after one finished since
    /// the baseline.
    pub fn check(&self) -> Result<()> {
        if self.custodian.pending()?.is_some() {
            return Err(Error::SigningOut);
        }
        if self.custodian.custody()? != self.custody {
            return Err(Error::Stale);
        }
        Ok(())
    }

    /// The saved credential for `slot` under its current policy. Never creates
    /// anything; a row saved under another policy or incarnation is missing.
    pub fn read(
        &self,
        viewer: &str,
        profile: &Profile,
        plugin: &str,
        slot: &SecretSlot,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let account = self.admit(viewer)?;
        // Nothing was ever saved in a profile without incarnations.
        let file = profile.read()?.ok_or(Error::Missing)?;
        let bytes = match self.keys.read(&account) {
            Ok(bytes) => bytes,
            Err(StoreError::Absent) => return Err(Error::Missing),
            Err(StoreError::Corrupt) => return Err(Error::Unreadable),
            Err(error) => return Err(Error::Store(error)),
        };
        let key = profile.key(&file, plugin, slot);
        let rows = Blob::decode(&bytes)?.rows;
        // Drop what this profile forgot now, not at the next save. Best
        // effort: a forgotten row is unreadable either way.
        let forgets = profile.forgets(&file);
        if rows.iter().any(|(k, _)| forgets(k)) {
            self.prune(&account, profile);
        }
        rows.into_iter()
            .find(|(k, _)| *k == key)
            .map(|(_, value)| value)
            .ok_or(Error::Missing)
    }

    /// What `slot` holds under its current policy, and what a save of it must
    /// still find. Never creates anything. A malformed item is unreadable, so
    /// Reset is offered; signing out, a failing store and the like are errors.
    pub fn status(
        &self,
        viewer: &str,
        profile: &Profile,
        plugin: &str,
        slot: &SecretSlot,
    ) -> Result<(SlotState, Fingerprint)> {
        let account = self.admit(viewer)?;
        let unsaved = (SlotState::Missing, Fingerprint(Seen::Row(None)));
        let unreadable = (SlotState::Unreadable, Fingerprint(Seen::Unknown));
        let Some(file) = profile.read()? else {
            return Ok(unsaved);
        };
        let bytes = match self.keys.read(&account) {
            Ok(bytes) => bytes,
            Err(StoreError::Absent) => return Ok(unsaved),
            Err(StoreError::Corrupt) => return Ok(unreadable),
            Err(error) => return Err(Error::Store(error)),
        };
        let mut rows = match Blob::decode(&bytes) {
            Ok(blob) => blob.rows,
            Err(Error::Unreadable) => return Ok(unreadable),
            Err(error) => return Err(error),
        };
        // As a save finds them: without what this profile forgot, dropped now.
        let forgets = profile.forgets(&file);
        if rows.iter().any(|(k, _)| forgets(k)) {
            self.prune(&account, profile);
            rows.retain(|(k, _)| !forgets(k));
        }
        let key = profile.key(&file, plugin, slot);
        let state = if rows.iter().any(|(k, _)| *k == key) {
            SlotState::Saved
        } else {
            SlotState::Missing
        };
        Ok((state, Fingerprint::of(&rows, &key)))
    }

    /// Save `value` for `slot`, replacing any saved one.
    pub fn save(
        &self,
        viewer: &str,
        profile: &Profile,
        plugin: &str,
        slot: &SecretSlot,
        value: &[u8],
    ) -> Result<()> {
        self.save_checked(viewer, profile, plugin, slot, value, None, &mut |publish| {
            publish()
        })
    }

    /// [`Self::save`], refusing with Changed unless the slot's row is still as
    /// `expected` saw it, and writing only through `gate`.
    #[allow(clippy::too_many_arguments)]
    pub fn save_checked(
        &self,
        viewer: &str,
        profile: &Profile,
        plugin: &str,
        slot: &SecretSlot,
        value: &[u8],
        expected: Option<&Fingerprint>,
        gate: Gate<'_>,
    ) -> Result<()> {
        if !valid_value(value) {
            return Err(Error::Value);
        }
        crate::valid_id(plugin).map_err(|_| Error::Invalid("plugin"))?;
        crate::valid_id(&slot.id).map_err(|_| Error::Invalid("slot"))?;
        let account = self.admit(viewer)?;
        profile.current()?;
        let change = |file: &Incarnations, rows: &mut Vec<(Key, Zeroizing<Vec<u8>>)>| {
            let key = profile.key(file, plugin, slot);
            if expected.is_some_and(|expected| !expected.admits(&Fingerprint::of(rows, &key))) {
                return Err(Error::Changed);
            }
            rows.retain(|(k, _)| !(k.scope == key.scope && k.slot == key.slot));
            rows.push((key, Zeroizing::new(value.to_vec())));
            Ok(true)
        };
        self.write(&account, profile, change, gate)
    }

    /// Remove one slot's credential.
    pub fn clear(&self, viewer: &str, profile: &Profile, plugin: &str, slot: &str) -> Result<()> {
        self.clear_checked(viewer, profile, plugin, slot, &mut |publish| publish())
    }
    /// [`Self::clear`], writing only through `gate`.
    pub fn clear_checked(
        &self,
        viewer: &str,
        profile: &Profile,
        plugin: &str,
        slot: &str,
        gate: Gate<'_>,
    ) -> Result<()> {
        let account = self.admit(viewer)?;
        if profile.read()?.is_none() {
            return Ok(());
        }
        let change = |file: &Incarnations, rows: &mut Vec<(Key, Zeroizing<Vec<u8>>)>| {
            let (scope, tag) = (
                profile.scope(file, plugin),
                profile.slot(file, plugin, slot),
            );
            let before = rows.len();
            rows.retain(|(k, _)| !(k.scope == scope && k.slot == tag));
            Ok(rows.len() != before)
        };
        self.write(&account, profile, change, gate)
    }

    /// Drop the rows `profile` forgot from every identity's item in this
    /// plugin home now, best effort. The app calls it right after management
    /// forgets, so an older incarnation file put back later finds no row.
    pub fn prune_all(&self, profile: &Profile) {
        let prefix = prefix(&self.home, &self.custodian.id);
        for found in self.keys.list(&prefix).unwrap_or_default() {
            let viewer = found.strip_prefix(&prefix);
            if let Some(account) = viewer.and_then(|viewer| self.admit(viewer).ok()) {
                self.prune(&account, profile);
            }
        }
    }

    /// Drop the rows `profile` forgot from `account`, best effort. Ungated:
    /// what the file read under the item's lock forgot stays forgotten.
    fn prune(&self, account: &str, profile: &Profile) {
        let _ = self.write(account, profile, |_, _| Ok(false), &mut |publish| publish());
    }

    /// Change `account`'s rows under its lock, dropping those `profile`
    /// forgot, and write them back through `gate` if anything changed.
    /// `profile`'s file is read under the lock too, so it is at least as new
    /// as the file any saved row was written under, and no newer row is
    /// dropped.
    fn write(
        &self,
        account: &str,
        profile: &Profile,
        change: impl FnOnce(&Incarnations, &mut Vec<(Key, Zeroizing<Vec<u8>>)>) -> Result<bool>,
        gate: Gate<'_>,
    ) -> Result<()> {
        let capacity = self.keys.capacity();
        let mut change = Some(change);
        self.keys.update(account, &mut |saved, write| {
            let file = profile
                .read()?
                .ok_or(Error::Invalid("credential incarnations"))?;
            let mut blob = saved.map(Blob::decode).transpose()?.unwrap_or_default();
            let before = blob.rows.len();
            // First, so `change` sees the rows a status showed.
            let forgets = profile.forgets(&file);
            blob.rows.retain(|(k, _)| !forgets(k));
            let changed = (change.take().expect("one update"))(&file, &mut blob.rows)?;
            if !changed && blob.rows.len() == before {
                return Ok(());
            }
            let bytes = blob.encode();
            if capacity.is_some_and(|capacity| bytes.len() > capacity) {
                return Err(Error::Full);
            }
            let mut written = false;
            gate(&mut || {
                written = true;
                Ok(write(&bytes)?)
            })?;
            if !written {
                // The gate allowed the write without running it.
                return Err(Error::Closed);
            }
            Ok(())
        })
    }

    /// Delete `viewer`'s item: every credential it saved in this plugin home
    /// here, across profiles. Allowed while a sign-out owes that deletion,
    /// which it then retries along with anything else owed here.
    pub fn reset(&self, viewer: &str) -> Result<()> {
        self.reset_checked(viewer, &mut |delete| delete())
    }
    /// [`Self::reset`], deleting the item through `gate`, which decides
    /// whether it happens and holds what orders it across the deletion.
    pub fn reset_checked(&self, viewer: &str, gate: Gate<'_>) -> Result<()> {
        let account = self.item(viewer)?;
        gate(&mut || match self.keys.delete(&account) {
            Ok(()) | Err(StoreError::Absent) => Ok(()),
            Err(error) => Err(Error::Store(error)),
        })?;
        // Best effort: what stays owed stays refused.
        let _ = self.custodian.settle(self.keys.as_ref());
        Ok(())
    }
}

fn open_nofollow(path: &Path, create: bool, write: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(write || create);
    if create {
        options.create(true).truncate(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Non-blocking, so a FIFO put at the path fails below, not hangs.
        options
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Opens a link itself, never its target, so the check below sees it.
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    Ok(file)
}

fn read_bounded(file: File, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(ErrorKind::FileTooLarge.into());
    }
    Ok(bytes)
}

/// Create `dir/name` with `bytes` unless it exists, through a private
/// temporary named with `prefix`, then sync `dir`: `false` when it existed.
fn publish_new(dir: &Path, name: &str, prefix: &str, bytes: &[u8]) -> Result<bool> {
    let mut temp = tempfile::Builder::new()
        .prefix(prefix)
        .suffix(".tmp")
        .tempfile_in(dir)
        .map_err(io)?;
    temp.write_all(bytes)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(io)?;
    match temp.persist_noclobber(dir.join(name)) {
        Ok(_) => {}
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => return Ok(false),
        Err(error) => return Err(io(error.error)),
    }
    sync_dir(dir).map_err(io)?;
    Ok(true)
}

/// Flush a folder's entries where the platform can; elsewhere only file
/// contents are flushed.
fn sync_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    return File::open(path)?.sync_all();
    #[cfg(not(unix))]
    fs::symlink_metadata(path).map(drop)
}

/// Whether only this OS account can replace or write what `meta` describes.
#[cfg(unix)]
fn private(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: geteuid takes nothing and cannot fail.
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0
}
/// Elsewhere the folder's inherited access from the OS account's home applies.
#[cfg(not(unix))]
fn private(_meta: &fs::Metadata) -> bool {
    true
}

fn random(bytes: &mut [u8]) -> Result<()> {
    getrandom::fill(bytes).map_err(|_| Error::Io("no randomness".into()))
}
/// Each part length-prefixed, hashed in place so no copy of a part is left.
fn digest(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part);
    }
    hasher.finalize().into()
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn valid_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
pub(crate) mod tests;
