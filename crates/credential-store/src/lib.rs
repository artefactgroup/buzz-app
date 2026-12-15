//! Credential primitives shared by human and agent identity owners.
//! Password encoding matches keyring's native Windows UTF-16 / Linux UTF-8 format.
//! Create-only writes, copies and deletes are serialized across cooperating app processes, not profiles.
//! Locks contain no secrets; missing/locked/broken secure storage never falls back.
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::path::Path;
#[cfg(any(target_os = "windows", target_os = "linux", test))]
use zeroize::Zeroize;
use zeroize::Zeroizing;

#[cfg(all(not(test), target_os = "macos", debug_assertions))]
mod dev_helper;

/// Debug-only: the selected local helper's answer for one item, or `None` when
/// no helper is configured. A helper failure never permits OS access.
#[cfg(all(not(test), target_os = "macos", debug_assertions))]
pub fn dev_item(
    operation: &str,
    service: &str,
    account: &str,
    value: &[u8],
) -> Option<Result<Zeroizing<Vec<u8>>>> {
    std::env::var_os("BUZZ_DEV_CREDENTIAL_HELPER")
        .map(|helper| dev_helper::item(&helper, operation, service, account, value))
}

pub const HUMAN_ACCOUNT: &str = "human";
pub const HUMAN_SERVICE: &str = human_service(cfg!(debug_assertions));
/// The human key's service before 1.0, which reads copy from.
pub const PREVIOUS_HUMAN_SERVICE: &str = human_store(cfg!(debug_assertions));
/// Names the files kept for the human key store: sign-out records and locks,
/// backups. It stays the service from before 1.0, so files older builds wrote
/// are still found.
pub const HUMAN_STORE: &str = human_store(cfg!(debug_assertions));

pub const fn human_service(debug: bool) -> &'static str {
    if debug {
        "xyz.block.buzz.desktop.identity.debug"
    } else {
        "xyz.block.buzz.desktop.identity"
    }
}

pub const fn human_store(debug: bool) -> &'static str {
    if debug {
        "dev.local.buzz.foundation.identity.debug"
    } else {
        "dev.local.buzz.foundation.identity"
    }
}

/// Sanitized outcomes. Only `Absent` permits creation of a new credential.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Absent,
    Occupied,
    Changed,
    Denied,
    Corrupt,
    /// Several Secret Service items match one service and account. Reads and
    /// deletes both refuse, and Buzz can't tell which item is the key.
    Ambiguous,
    Unavailable,
    Busy,
}
type Result<T> = std::result::Result<T, Error>;

/// Replaces an item's whole value; see [`update_secret`].
pub type Write<'a> = &'a mut dyn FnMut(&[u8]) -> Result<()>;

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn error(value: keyring::Error) -> Error {
    match value {
        keyring::Error::NoEntry => Error::Absent,
        keyring::Error::NoStorageAccess(_) => Error::Denied,
        keyring::Error::BadEncoding(mut bytes) => {
            bytes.zeroize();
            Error::Corrupt
        }
        keyring::Error::Ambiguous(_) => Error::Ambiguous,
        _ => Error::Unavailable,
    }
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
trait Backend {
    fn read(&self) -> Result<Zeroizing<Vec<u8>>>;
    fn write(&self, value: &str) -> Result<()>;
    /// Raw bytes, stored unchanged: Windows keeps a password as UTF-16.
    fn read_secret(&self) -> Result<Zeroizing<Vec<u8>>>;
    fn write_secret(&self, value: &[u8]) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

// Unit tests cannot accidentally call the real OS adapter.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
impl Backend for keyring::Entry {
    fn read(&self) -> Result<Zeroizing<Vec<u8>>> {
        self.get_password()
            .map(|value| Zeroizing::new(value.into_bytes()))
            .map_err(error)
    }
    fn write(&self, value: &str) -> Result<()> {
        self.set_password(value).map_err(error)
    }
    fn read_secret(&self) -> Result<Zeroizing<Vec<u8>>> {
        self.get_secret().map(Zeroizing::new).map_err(error)
    }
    fn write_secret(&self, value: &[u8]) -> Result<()> {
        self.set_secret(value).map_err(error)
    }
    fn delete(&self) -> Result<()> {
        self.delete_credential().map_err(error)
    }
}

#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
fn entry(service: &str, account: &str) -> Result<keyring::Entry> {
    keyring::Entry::new(service, account).map_err(error)
}

/// The OS account's home folder, not HOME/XDG overrides, profile, worktree or
/// temp paths: every process acting for this account must find the same files
/// beside its credentials. Holds no secret.
pub fn os_account_home() -> Result<std::path::PathBuf> {
    #[cfg(unix)]
    let home = nix::unistd::User::from_uid(nix::unistd::Uid::effective())
        .map_err(|_| Error::Unavailable)?
        .map(|user| user.dir);
    #[cfg(windows)]
    let home = dirs::home_dir(); // Windows Known Folder API, not environment.
    home.filter(|path| path.is_absolute())
        .ok_or(Error::Unavailable)
}

fn lock_root() -> Result<std::path::PathBuf> {
    // All processes writing the same per-user entry must share its lock.
    Ok(os_account_home()?.join(".buzz-foundation/credential-locks"))
}

/// Read an exact service/account without consulting any other credential.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn read(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    entry(service, account)?.read()
}

/// Add a credential only if a fresh read under its interprocess lock is absent.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn add(service: &str, account: &str, value: &[u8]) -> Result<()> {
    add_entry(
        &entry(service, account)?,
        &lock_root()?,
        service,
        account,
        value,
    )
}

/// Write a credential whether or not one is saved, under the same lock as
/// creates and deletes. For settings a person replaces, never for identities.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn replace(service: &str, account: &str, value: &[u8]) -> Result<()> {
    replace_entry(
        &entry(service, account)?,
        &lock_root()?,
        service,
        account,
        value,
    )
}

/// Delete only the exact credential, serialized with this app's creates/deletes.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn delete(service: &str, account: &str) -> Result<()> {
    delete_entry(&entry(service, account)?, &lock_root()?, service, account)
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn add_entry(
    entry: &impl Backend,
    root: &Path,
    service: &str,
    account: &str,
    value: &[u8],
) -> Result<()> {
    let value = std::str::from_utf8(value).map_err(|_| Error::Corrupt)?;
    let _lock = acquire(root, service, account)?;
    match entry.read() {
        Ok(_) => return Err(Error::Occupied),
        Err(Error::Absent) => {}
        Err(error) => return Err(error),
    }
    entry.write(value)
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn replace_entry(
    entry: &impl Backend,
    root: &Path,
    service: &str,
    account: &str,
    value: &[u8],
) -> Result<()> {
    let value = std::str::from_utf8(value).map_err(|_| Error::Corrupt)?;
    let _lock = acquire(root, service, account)?;
    entry.write(value)
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn delete_entry(entry: &impl Backend, root: &Path, service: &str, account: &str) -> Result<()> {
    let _lock = acquire(root, service, account)?;
    entry.delete()
}

/// Read an exact item's raw bytes, which [`update_secret`] writes.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn read_secret(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    entry(service, account)?.read_secret()
}

/// Change one item's raw bytes under the same lock as creates and deletes.
/// `change` gets the saved bytes, `None` when there are none, and a
/// [`Write`] that replaces them; not calling it leaves the item as it is.
#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn update_secret<E: From<Error>>(
    service: &str,
    account: &str,
    change: impl FnOnce(Option<&[u8]>, Write<'_>) -> std::result::Result<(), E>,
) -> std::result::Result<(), E> {
    #[cfg(target_os = "windows")]
    let entry = &LocalEntry(entry(service, account)?, service, account);
    #[cfg(target_os = "linux")]
    let entry = &entry(service, account)?;
    update_entry(entry, &lock_root()?, service, account, change)
}

/// An item whose raw bytes are written to stay on this computer. keyring
/// writes one that roams with a domain account's profile.
#[cfg(all(not(test), target_os = "windows"))]
struct LocalEntry<'a>(keyring::Entry, &'a str, &'a str);

#[cfg(all(not(test), target_os = "windows"))]
impl Backend for LocalEntry<'_> {
    fn read(&self) -> Result<Zeroizing<Vec<u8>>> {
        self.0.read()
    }
    fn write(&self, value: &str) -> Result<()> {
        self.0.write(value)
    }
    fn read_secret(&self) -> Result<Zeroizing<Vec<u8>>> {
        self.0.read_secret()
    }
    fn write_secret(&self, value: &[u8]) -> Result<()> {
        use windows_sys::Win32::Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        };
        let Self(_, service, account) = self;
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
        // keyring names an item `<account>.<service>` and finds it by that.
        let mut target = wide(&format!("{account}.{service}"));
        let mut user = wide(account);
        let mut blob = Zeroizing::new(value.to_vec());
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            CredentialBlobSize: u32::try_from(blob.len()).map_err(|_| Error::Unavailable)?,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: user.as_mut_ptr(),
            ..Default::default()
        };
        // SAFETY: the strings are NUL-terminated and, like the blob, outlive
        // the call, which copies them; the other fields are zero.
        if unsafe { CredWriteW(&credential, 0) } != 0 {
            return Ok(());
        }
        const ERROR_NO_SUCH_LOGON_SESSION: u32 = 1312;
        // SAFETY: GetLastError takes nothing and cannot fail.
        Err(
            match unsafe { windows_sys::Win32::Foundation::GetLastError() } {
                ERROR_NO_SUCH_LOGON_SESSION => Error::Denied,
                _ => Error::Unavailable,
            },
        )
    }
    fn delete(&self) -> Result<()> {
        self.0.delete()
    }
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn update_entry<E: From<Error>>(
    entry: &impl Backend,
    root: &Path,
    service: &str,
    account: &str,
    change: impl FnOnce(Option<&[u8]>, Write<'_>) -> std::result::Result<(), E>,
) -> std::result::Result<(), E> {
    let _lock = acquire(root, service, account)?;
    let current = match entry.read_secret() {
        Ok(value) => Some(value),
        Err(Error::Absent) => None,
        Err(error) => return Err(error.into()),
    };
    change(current.as_deref().map(Vec::as_slice), &mut |value| {
        entry.write_secret(value)
    })
}

/// The accounts saved under `service` that start with `prefix`, which can't
/// be empty or hold a wildcard. Windows returns every match's value too; each
/// is zeroed, unused, before it is freed.
#[cfg(all(not(test), target_os = "windows"))]
pub fn list(service: &str, prefix: &str) -> Result<Vec<String>> {
    use windows_sys::Win32::Security::Credentials::{
        CredEnumerateW, CredFree, CREDENTIALW, CRED_TYPE_GENERIC,
    };
    if prefix.is_empty() || prefix.contains(['*', '\0']) {
        return Err(Error::Unavailable);
    }
    // keyring names an item `<account>.<service>`.
    let suffix = format!(".{service}");
    let filter: Vec<u16> = format!("{prefix}*").encode_utf16().chain([0]).collect();
    let mut count = 0;
    let mut found: *mut *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: the filter is NUL-terminated; the out-pointers are valid.
    if unsafe { CredEnumerateW(filter.as_ptr(), 0, &mut count, &mut found) } == 0 {
        const ERROR_NOT_FOUND: u32 = 1168;
        // SAFETY: GetLastError takes nothing and cannot fail.
        return match unsafe { windows_sys::Win32::Foundation::GetLastError() } {
            ERROR_NOT_FOUND => Ok(Vec::new()),
            _ => Err(Error::Unavailable),
        };
    }
    // SAFETY: on success `found` holds `count` credential pointers until freed.
    let credentials = unsafe { std::slice::from_raw_parts(found, count as usize) };
    for &credential in credentials {
        // SAFETY: each pointer names a credential CredEnumerateW returned,
        // whose blob, when present, holds `CredentialBlobSize` bytes.
        let credential = unsafe { &*credential };
        if !credential.CredentialBlob.is_null() {
            // SAFETY: as above; the buffer is ours until CredFree.
            unsafe {
                std::slice::from_raw_parts_mut(
                    credential.CredentialBlob,
                    credential.CredentialBlobSize as usize,
                )
            }
            .zeroize();
        }
    }
    let accounts = credentials
        .iter()
        .filter_map(|&credential| {
            // SAFETY: each pointer names a credential CredEnumerateW returned.
            let credential = unsafe { &*credential };
            if credential.Type != CRED_TYPE_GENERIC || credential.TargetName.is_null() {
                return None;
            }
            // SAFETY: TargetName is a NUL-terminated wide string.
            let name = unsafe {
                let len = (0..)
                    .take_while(|&i| *credential.TargetName.add(i) != 0)
                    .count();
                String::from_utf16(std::slice::from_raw_parts(credential.TargetName, len)).ok()?
            };
            name.strip_suffix(&suffix)
                .filter(|account| account.starts_with(prefix))
                .map(str::to_owned)
        })
        .collect();
    // SAFETY: frees the buffer CredEnumerateW allocated, once.
    unsafe { CredFree(found.cast()) };
    Ok(accounts)
}

/// The accounts saved under `service` that start with `prefix`. Reads only
/// the items' attributes, never a value, so a locked collection stays locked.
/// A locked item can hide its account; one that does is `Denied`, never
/// skipped, so a caller can't take the list for complete.
#[cfg(all(not(test), target_os = "linux"))]
pub fn list(service: &str, prefix: &str) -> Result<Vec<String>> {
    use dbus_secret_service::{EncryptionType, SecretService};
    let unavailable = |_| Error::Unavailable;
    let secrets = SecretService::connect(EncryptionType::Plain).map_err(unavailable)?;
    let found = secrets
        .search_items(std::collections::HashMap::from([("service", service)]))
        .map_err(unavailable)?;
    let mut accounts = Vec::new();
    for item in found.unlocked.iter().chain(&found.locked) {
        let mut attributes = item.get_attributes().map_err(unavailable)?;
        if let Some(account) = attributes.remove("username") {
            if account.starts_with(prefix) {
                accounts.push(account);
            }
        } else if item.is_locked().map_err(unavailable)? {
            return Err(Error::Denied);
        }
    }
    // Another collection may hold the same name.
    accounts.sort();
    accounts.dedup();
    Ok(accounts)
}

struct Lock(File);

impl Drop for Lock {
    fn drop(&mut self) {
        // fork/dup can retain the open-file description after our descriptor
        // closes. Explicitly release ownership when the operation finishes.
        let _ = self.0.unlock();
    }
}

fn acquire(root: &Path, service: &str, account: &str) -> Result<Lock> {
    if !root.is_absolute() {
        return Err(Error::Unavailable);
    }
    fs::create_dir_all(root).map_err(|_| Error::Unavailable)?;
    let mut hash = Sha256::new();
    hash.update(service.as_bytes());
    hash.update([0]);
    hash.update(account.as_bytes());
    let path = root.join(format!("{}.lock", hex::encode(hash.finalize())));
    // The file is never read, written, truncated or removed; it contains no
    // secrets. These advisory locks coordinate this app, not hostile OS peers.
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|_| Error::Unavailable)?;
    // Unlike a blocking lock, contention cannot strand an IPC worker behind a
    // second process's credential-consent dialog. Retry is explicitly user-driven.
    file.try_lock().map_err(|e| match e {
        std::fs::TryLockError::WouldBlock => Error::Busy,
        std::fs::TryLockError::Error(_) => Error::Unavailable,
    })?;
    Ok(Lock(file))
}

/// Read an item under its current service or, absent there, copy the one
/// saved under its service from before 1.0 to it (see [`copy`]), keeping the
/// old item for older builds. A key saved under the current service wins, even
/// if it differs: it may be newer. Every failure is returned, never absence.
pub fn read_or_copy<T, E>(
    current: impl Fn() -> std::result::Result<Option<T>, E>,
    copy: impl FnOnce() -> std::result::Result<(), E>,
) -> std::result::Result<Option<T>, E> {
    if let Some(value) = current()? {
        return Ok(Some(value));
    }
    let copied = copy();
    // Another copy of the app may have saved it first.
    match current()? {
        Some(value) => Ok(Some(value)),
        None => copied.map(|()| None),
    }
}

/// Copy the item saved under `previous` to `service`, create-only. It holds the
/// previous item's lock, which deleting that item takes too, so no delete falls
/// between the read and the write to have the copy bring a deleted key back. An
/// absent previous item, or a current one another copy saved first, leaves
/// nothing to do.
#[cfg(all(
    not(test),
    any(target_os = "macos", target_os = "windows", target_os = "linux")
))]
pub fn copy(previous: &str, service: &str, account: &str) -> Result<()> {
    copy_with(
        &lock_root()?,
        previous,
        account,
        || read(previous, account),
        |value| add(service, account, value),
    )
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux", test))]
fn copy_with(
    root: &Path,
    previous: &str,
    account: &str,
    read: impl FnOnce() -> Result<Zeroizing<Vec<u8>>>,
    add: impl FnOnce(&[u8]) -> Result<()>,
) -> Result<()> {
    let _lock = acquire(root, previous, account)?;
    match read() {
        Ok(value) => match add(&value) {
            Ok(()) | Err(Error::Occupied) => Ok(()),
            Err(error) => Err(error),
        },
        Err(Error::Absent) => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(not(test))]
fn optional(result: Result<Zeroizing<Vec<u8>>>) -> Result<Option<Zeroizing<Vec<u8>>>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(Error::Absent) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Whether this is a debug build `just desktop me` started, which signs in with
/// the release build's human key. Only that launcher sets the variable.
pub fn reads_release_human() -> bool {
    cfg!(debug_assertions)
        && std::env::var_os("BUZZ_DEV_RELEASE_KEY").as_deref() == Some(std::ffi::OsStr::new("1"))
}

/// The human identity the desktop app signs with. A `just desktop me` build reads
/// the release build's key, read-only: it never copies, replaces or deletes it,
/// and creates, imports and Sign out still use only its own item. With no release
/// key saved it falls back to its own.
#[cfg(not(test))]
pub fn read_human() -> Result<Zeroizing<Vec<u8>>> {
    release_or_own(
        reads_release_human(),
        |service| read(service, HUMAN_ACCOUNT),
        read_own_human,
    )
}

/// The release key, under its current service or the one from before 1.0, else
/// this build's own. Only absence falls through: a denied or broken read of the
/// release key never swaps in another key.
fn release_or_own(
    release: bool,
    read: impl Fn(&str) -> Result<Zeroizing<Vec<u8>>>,
    own: impl FnOnce() -> Result<Zeroizing<Vec<u8>>>,
) -> Result<Zeroizing<Vec<u8>>> {
    if release {
        for service in [human_service(false), human_store(false)] {
            match read(service) {
                Err(Error::Absent) => {}
                result => return result,
            }
        }
    }
    own()
}

/// Read only this build's own human identity; never create or select another
/// key. One saved before 1.0 is copied to the current service first.
#[cfg(not(test))]
pub fn read_own_human() -> Result<Zeroizing<Vec<u8>>> {
    read_or_copy(
        || optional(read(HUMAN_SERVICE, HUMAN_ACCOUNT)),
        || copy(PREVIOUS_HUMAN_SERVICE, HUMAN_SERVICE, HUMAN_ACCOUNT),
    )?
    .ok_or(Error::Absent)
}

/// Read the human identity without copying it: under the current service, else
/// the one from before 1.0. For tools other than the desktop app, since a
/// Keychain item trusts only the binary that created it.
#[cfg(not(test))]
pub fn find_human() -> Result<Zeroizing<Vec<u8>>> {
    match read(HUMAN_SERVICE, HUMAN_ACCOUNT) {
        Err(Error::Absent) => read(PREVIOUS_HUMAN_SERVICE, HUMAN_ACCOUNT),
        result => result,
    }
}

/// Read the human identity saved under its service from before 1.0.
#[cfg(not(test))]
pub fn read_previous_human() -> Result<Zeroizing<Vec<u8>>> {
    read(PREVIOUS_HUMAN_SERVICE, HUMAN_ACCOUNT)
}

/// Read an exact service/account from the default Keychain, which `add` writes.
#[cfg(all(not(test), target_os = "macos"))]
pub fn read(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item("read", service, account, &[]) {
        return result;
    }
    use security_framework::os::macos::keychain::SecKeychain;
    SecKeychain::default()
        .map_err(mac_error)?
        .find_generic_password(service, account)
        .map(|(password, _)| Zeroizing::new(password.to_vec()))
        .map_err(mac_error)
}

/// Add a credential; Keychain refuses to replace a saved one.
#[cfg(all(not(test), target_os = "macos"))]
pub fn add(service: &str, account: &str, value: &[u8]) -> Result<()> {
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item("add", service, account, value) {
        return result.map(|_| ());
    }
    use security_framework::os::macos::keychain::SecKeychain;
    SecKeychain::default()
        .map_err(mac_error)?
        .add_generic_password(service, account, value)
        .map_err(mac_error)
}

/// Write a credential whether or not one is saved, updating a saved item in
/// place so a failed write keeps it. For settings, never for identities.
#[cfg(all(not(test), target_os = "macos"))]
pub fn replace(service: &str, account: &str, value: &[u8]) -> Result<()> {
    use security_framework::os::macos::keychain::SecKeychain;
    let _lock = acquire(&lock_root()?, service, account)?;
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item("replace", service, account, value) {
        return result.map(|_| ());
    }
    let keychain = SecKeychain::default().map_err(mac_error)?;
    match keychain.find_generic_password(service, account) {
        Ok((_, mut item)) => item.set_password(value).map_err(mac_error),
        Err(error) if mac_error(error) == Error::Absent => keychain
            .add_generic_password(service, account, value)
            .map_err(mac_error),
        Err(error) => Err(mac_error(error)),
    }
}

/// Delete only the exact credential, under the same lock as [`copy`], and
/// confirm it is gone: Keychain's delete reports no failure. Never asks for
/// the value, so it doesn't prompt even for an item another build saved.
#[cfg(all(not(test), target_os = "macos"))]
pub fn delete(service: &str, account: &str) -> Result<()> {
    use security_framework::os::macos::keychain::SecKeychain;
    let _lock = acquire(&lock_root()?, service, account)?;
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item("delete", service, account, &[]) {
        return result.map(|_| ());
    }
    let keychain = SecKeychain::default().map_err(mac_error)?;
    find_item(&keychain, service, account)?
        .ok_or(Error::Absent)?
        .delete();
    match find_item(&keychain, service, account)? {
        Some(_) => Err(Error::Unavailable),
        None => Ok(()),
    }
}

/// The exact item in `keychain`, found by reference only, without its value.
#[cfg(all(not(test), target_os = "macos"))]
fn find_item(
    keychain: &security_framework::os::macos::keychain::SecKeychain,
    service: &str,
    account: &str,
) -> Result<Option<security_framework::os::macos::keychain_item::SecKeychainItem>> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Reference, SearchResult};
    let found = ItemSearchOptions::new()
        .keychains(std::slice::from_ref(keychain))
        .class(ItemClass::generic_password())
        .service(service)
        .account(account)
        .load_refs(true)
        .search();
    let found = match found {
        Ok(found) => found,
        Err(error) if mac_error(error) == Error::Absent => return Ok(None),
        Err(error) => return Err(mac_error(error)),
    };
    let mut items = found.into_iter().filter_map(|found| match found {
        SearchResult::Ref(Reference::KeychainItem(item)) => Some(item),
        _ => None,
    });
    match (items.next(), items.next()) {
        (Some(item), None) => Ok(Some(item)),
        _ => Err(Error::Unavailable),
    }
}

/// Read an exact item's raw bytes, which [`update_secret`] writes.
#[cfg(all(not(test), target_os = "macos"))]
pub fn read_secret(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    read(service, account)
}

/// Change one item's raw bytes under the same lock as creates and deletes,
/// updating a saved item in place so a failed write keeps it. `change` gets
/// the saved bytes, `None` when there are none, and a [`Write`] that
/// replaces them; not calling it leaves the item as it is.
#[cfg(all(not(test), target_os = "macos"))]
pub fn update_secret<E: From<Error>>(
    service: &str,
    account: &str,
    change: impl FnOnce(Option<&[u8]>, Write<'_>) -> std::result::Result<(), E>,
) -> std::result::Result<(), E> {
    use security_framework::os::macos::keychain::SecKeychain;
    let _lock = acquire(&lock_root()?, service, account)?;
    #[cfg(debug_assertions)]
    if let Some(current) = dev_item("read", service, account, &[]) {
        let current = optional(current)?;
        return change(current.as_deref().map(Vec::as_slice), &mut |value| {
            dev_item("replace", service, account, value)
                .ok_or(Error::Unavailable)?
                .map(drop)
        });
    }
    let keychain = SecKeychain::default().map_err(mac_error)?;
    let (password, mut item) = match keychain.find_generic_password(service, account) {
        Ok((password, item)) => (Some(password), Some(item)),
        Err(error) if mac_error(error) == Error::Absent => (None, None),
        Err(error) => return Err(mac_error(error).into()),
    };
    change(
        password.as_ref().map(|password| password.as_ref()),
        &mut |value| match &mut item {
            Some(item) => item.set_password(value).map_err(mac_error),
            None => keychain
                .add_generic_password(service, account, value)
                .map(drop)
                .map_err(mac_error),
        },
    )
}

/// The accounts saved under `service` in the default Keychain that start
/// with `prefix`. Asks for attributes only, never a value, so it doesn't
/// prompt even for an item another build saved.
#[cfg(all(not(test), target_os = "macos"))]
pub fn list(service: &str, prefix: &str) -> Result<Vec<String>> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::os::macos::keychain::SecKeychain;
    // A development helper serves exact items only.
    #[cfg(debug_assertions)]
    if std::env::var_os("BUZZ_DEV_CREDENTIAL_HELPER").is_some() {
        return Err(Error::Unavailable);
    }
    let found = ItemSearchOptions::new()
        .keychains(&[SecKeychain::default().map_err(mac_error)?])
        .class(ItemClass::generic_password())
        .service(service)
        .load_attributes(true)
        .limit(Limit::All)
        .search();
    let found = match found {
        Ok(found) => found,
        Err(error) if mac_error(error) == Error::Absent => return Ok(Vec::new()),
        Err(error) => return Err(mac_error(error)),
    };
    Ok(found
        .iter()
        .filter_map(|item| item.simplify_dict()?.remove("acct"))
        .filter(|account| account.starts_with(prefix))
        .collect())
}

#[cfg(all(not(test), target_os = "macos"))]
fn mac_error(error: security_framework::base::Error) -> Error {
    match error.code() {
        -25300 => Error::Absent,
        -25299 => Error::Occupied,
        -128 | -25293 | -25308 => Error::Denied,
        _ => Error::Unavailable,
    }
}

#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
fn read(_: &str, _: &str) -> Result<Zeroizing<Vec<u8>>> {
    Err(Error::Unavailable)
}

#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
fn copy(_: &str, _: &str, _: &str) -> Result<()> {
    Err(Error::Unavailable)
}

#[cfg(test)]
mod tests;

/// Session records have a distinct mutable owner. Human-key `add` remains create-only.
/// Erase an indexed session without reading its contents or knowing its schema.
#[cfg(not(test))]
pub fn delete_session(service: &str, account: &str) -> Result<()> {
    if !service.starts_with("xyz.block.buzz.desktop.federated-session") {
        return Err(Error::Denied);
    }
    let _lock = acquire(&lock_root()?, service, account)?;
    #[cfg(all(target_os = "macos", debug_assertions))]
    if let Some(result) = dev_item("delete", service, account, &[]) {
        return result.map(|_| ());
    }
    #[cfg(target_os = "macos")]
    return security_framework::passwords::delete_generic_password(service, account)
        .map_err(mac_error);
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    return entry(service, account)?.delete();
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    Err(Error::Unavailable)
}

/// Session records have a distinct mutable owner. Human-key `add` remains create-only.
/// Compare the entire previously read record under the same interprocess lock.
#[cfg(not(test))]
pub fn compare_session(
    service: &str,
    account: &str,
    expected: Option<&[u8]>,
    replacement: Option<&[u8]>,
) -> Result<()> {
    if !service.starts_with("xyz.block.buzz.desktop.federated-session") {
        return Err(Error::Denied);
    }
    let _lock = acquire(&lock_root()?, service, account)?;
    let current = match read_session(service, account) {
        Ok(value) => Some(value),
        Err(Error::Absent) => None,
        Err(error) => return Err(error),
    };
    if current.as_deref().map(|v| v.as_slice()) != expected {
        return Err(Error::Changed);
    }
    let result = session_write(service, account, replacement);
    #[cfg(all(target_os = "macos", debug_assertions))]
    if result == Err(Error::Unavailable) && std::env::var_os("BUZZ_DEV_CREDENTIAL_HELPER").is_some()
    {
        let stored = match read_session(service, account) {
            Ok(value) => Some(value),
            Err(Error::Absent) => None,
            Err(_) => return result,
        };
        if stored.as_deref().map(|value| value.as_slice()) == replacement {
            return Ok(());
        }
    }
    result
}

#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
pub fn read_session(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    read(service, account)
}

#[cfg(all(not(test), any(target_os = "windows", target_os = "linux")))]
fn session_write(service: &str, account: &str, value: Option<&[u8]>) -> Result<()> {
    let entry = entry(service, account)?;
    match value {
        Some(value) => entry.write(std::str::from_utf8(value).map_err(|_| Error::Corrupt)?),
        None => match entry.delete() {
            Err(Error::Absent) => Ok(()),
            result => result,
        },
    }
}

#[cfg(all(not(test), target_os = "macos"))]
pub fn read_session(service: &str, account: &str) -> Result<Zeroizing<Vec<u8>>> {
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item("read", service, account, &[]) {
        return result;
    }
    use security_framework::os::macos::keychain::SecKeychain;
    SecKeychain::default()
        .map_err(mac_error)?
        .find_generic_password(service, account)
        .map(|(password, _)| Zeroizing::new(password.to_vec()))
        .map_err(mac_error)
}

#[cfg(all(not(test), target_os = "macos"))]
fn session_write(service: &str, account: &str, value: Option<&[u8]>) -> Result<()> {
    #[cfg(debug_assertions)]
    if let Some(result) = dev_item(
        if value.is_some() { "replace" } else { "delete" },
        service,
        account,
        value.unwrap_or_default(),
    ) {
        return match result {
            Err(Error::Absent) if value.is_none() => Ok(()),
            result => result.map(|_| ()),
        };
    }
    use security_framework::os::macos::keychain::SecKeychain;
    let keychain = SecKeychain::default().map_err(mac_error)?;
    match (keychain.find_generic_password(service, account), value) {
        (Ok((_, mut item)), Some(value)) => item.set_password(value).map_err(mac_error),
        (Err(error), Some(value)) if mac_error(error) == Error::Absent => keychain
            .add_generic_password(service, account, value)
            .map(|_| ())
            .map_err(mac_error),
        (Ok((_, item)), None) => {
            item.delete();
            match read_session(service, account) {
                Err(Error::Absent) => Ok(()),
                Ok(_) => Err(Error::Unavailable),
                Err(error) => Err(error),
            }
        }
        (Err(error), None) if mac_error(error) == Error::Absent => Ok(()),
        (Err(error), _) => Err(mac_error(error)),
    }
}

#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
pub fn read_session(_: &str, _: &str) -> Result<Zeroizing<Vec<u8>>> {
    Err(Error::Unavailable)
}
#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
fn session_write(_: &str, _: &str, _: Option<&[u8]>) -> Result<()> {
    Err(Error::Unavailable)
}
