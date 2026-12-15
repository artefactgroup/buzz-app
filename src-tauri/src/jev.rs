//! The saved TypeSafe keys, one per community, which the `typesafe` decision
//! backend sends with that community's requests (see `decisions.rs`). Native
//! code owns the keys: each is kept in the OS credential
//! store under Buzz's own item, apart from Janet's, and it is never sent back
//! to the webview or given to an agent process. On macOS the item is created
//! by the Buzz binary, so only that binary reads it without a prompt; an
//! agent's shell cannot.
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

#[cfg_attr(test, allow(dead_code))]
pub(crate) const KEY_SERVICE: &str = if cfg!(debug_assertions) {
    "xyz.block.buzz.desktop.jev-key.debug"
} else {
    "xyz.block.buzz.desktop.jev-key"
};
/// The service before 1.0. Reads copy a key found only there; clearing removes it too.
#[cfg_attr(test, allow(dead_code))]
const PREVIOUS_KEY_SERVICE: &str = if cfg!(debug_assertions) {
    "dev.local.buzz.foundation.jev-key.debug"
} else {
    "dev.local.buzz.foundation.jev-key"
};
/// The one key saved before keys were per community. Only `adopt` reads it,
/// to give it to the communities joined then. It is kept: Stable builds,
/// which share the release service with Beta, read only this account.
pub(crate) const KEY_ACCOUNT: &str = "typesafe";
/// The fingerprint of the old key, or `none`, that `adopt` last gave to the
/// communities joined then. While the old key is unchanged a later launch
/// gives nothing, so a community's key removed since stays removed. When
/// Stable changes or removes it, `adopt` passes the change to each community
/// still holding the previous copy or no key.
pub(crate) const ADOPTED_ACCOUNT: &str = "typesafe-adopted";
pub(crate) const MODEL: &str = "jev-1.13.0";
const KEY_LIMIT: usize = 512;

/// The account of `community`'s key: `typesafe:` and the community's host as
/// Builderlab names it, so every spelling of one relay shares one key.
/// `None` when `community` is not a relay URL.
pub(crate) fn account(community: &str) -> Option<String> {
    crate::decisions::community_host(community).map(|host| format!("{KEY_ACCOUNT}:{host}"))
}

/// Where the keys live, each under its account.
pub(crate) trait KeyStore: Send + Sync {
    fn read(&self, account: &str) -> Result<Option<Zeroizing<String>>, String>;
    fn replace(&self, account: &str, key: &str) -> Result<(), String>;
    fn clear(&self, account: &str) -> Result<(), String>;
}

pub(crate) struct JevHost {
    store: Arc<dyn KeyStore>,
    /// Each account's key once read: the Keychain is asked once per
    /// community, then kept current by set and clear. A failed read is not
    /// kept, and a key the service refuses is read again, so one removed
    /// outside the app is seen on the next call.
    keys: Mutex<HashMap<String, Option<Zeroizing<String>>>>,
    /// The accounts of an `adopt` that failed, while the old key may still
    /// be waiting to reach them. Empty once one succeeds.
    adopting: Mutex<BTreeSet<String>>,
}

fn account_of(community: &str) -> Result<String, String> {
    account(community).ok_or_else(|| "That is not a community".to_string())
}

impl JevHost {
    pub(crate) fn new() -> Self {
        Self::with(Box::new(OsKeyStore))
    }
    pub(crate) fn with(store: Box<dyn KeyStore>) -> Self {
        Self {
            store: Arc::from(store),
            keys: Mutex::new(HashMap::new()),
            adopting: Mutex::new(BTreeSet::new()),
        }
    }
    /// Runs `work` on the store off the async runtime. The store can block
    /// on a consent dialog; a caller's deadline still applies while it waits.
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&dyn KeyStore) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || work(store.as_ref()))
            .await
            .map_err(|_| "The Keychain is unavailable".to_string())?
    }
    /// `community`'s saved key, or `None` when it has none. A Keychain that
    /// cannot be read is an error, not a missing key, and so is a key the
    /// old one has yet to reach after a failed `adopt`.
    pub(crate) async fn key(&self, community: &str) -> Result<Option<Zeroizing<String>>, String> {
        let account = account_of(community)?;
        let mut keys = self.keys.lock().await;
        if let Some(key) = keys.get(&account) {
            return Ok(key.clone());
        }
        let read = {
            let account = account.clone();
            self.run(move |store| store.read(&account)).await?
        };
        if read.is_none() && self.adopting.lock().await.contains(&account) {
            return Err("The saved TypeSafe key could not be given to this community".into());
        }
        keys.insert(account, read.clone());
        Ok(read)
    }
    pub(crate) async fn forget(&self, community: &str) {
        if let Some(account) = account(community) {
            self.keys.lock().await.remove(&account);
        }
    }
    pub(crate) async fn configured(&self, community: &str) -> Result<bool, String> {
        Ok(self.key(community).await?.is_some())
    }
    pub(crate) async fn set(&self, community: &str, value: &str) -> Result<(), String> {
        let account = account_of(community)?;
        let value = value.trim();
        if value.is_empty()
            || value.len() > KEY_LIMIT
            || !value.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err("That does not look like a TypeSafe API key".into());
        }
        let mut keys = self.keys.lock().await;
        let saved = Zeroizing::new(value.to_owned());
        {
            let (account, write) = (account.clone(), saved.clone());
            self.run(move |store| store.replace(&account, &write))
                .await?;
        }
        keys.insert(account, Some(saved));
        Ok(())
    }
    /// Removes `community`'s key. After a failed `adopt`, it first gives the
    /// old key to the other communities still waiting for it and records the
    /// adoption done, so a later `adopt` cannot bring the removed key back;
    /// if that fails, nothing is removed.
    pub(crate) async fn clear(&self, community: &str) -> Result<(), String> {
        let account = account_of(community)?;
        let mut keys = self.keys.lock().await;
        let mut adopting = self.adopting.lock().await;
        let others: BTreeSet<String> = adopting
            .iter()
            .filter(|other| **other != account)
            .cloned()
            .collect();
        let finishing = !adopting.is_empty();
        let cleared = {
            let account = account.clone();
            let others = others.clone();
            self.run(move |store| {
                if finishing {
                    give_old_key(store, &others)?;
                }
                store.clear(&account)
            })
            .await
        };
        if finishing {
            // Some copies may be saved even when a later step failed.
            for other in &others {
                keys.remove(other);
            }
        }
        cleared?;
        adopting.clear();
        keys.insert(account, None);
        Ok(())
    }
    /// Gives the key saved before keys were per community to each of
    /// `communities` that has no key of its own, so each community's key is
    /// then its own, and again whenever Stable changes that key. The old key
    /// stays for Stable builds; adoption is recorded done only once every
    /// copy is saved, and until then a later call tries again.
    pub(crate) async fn adopt(&self, communities: &[String]) -> Result<(), String> {
        let accounts: BTreeSet<String> = communities.iter().filter_map(|c| account(c)).collect();
        if accounts.is_empty() {
            return Ok(());
        }
        let mut keys = self.keys.lock().await;
        let mut adopting = self.adopting.lock().await;
        let copied = {
            let accounts = accounts.clone();
            self.run(move |store| give_old_key(store, &accounts)).await
        };
        // Some copies may be saved even when a later step failed: read them
        // again.
        for account in &accounts {
            keys.remove(account);
        }
        *adopting = if copied.is_ok() {
            BTreeSet::new()
        } else {
            accounts
        };
        copied
    }
}

/// Gives the old key to each of `accounts` holding no key or a copy given
/// before, then records the old key's fingerprint, keeping the old key.
/// While the fingerprint is the one recorded it gives nothing; once the old
/// key changes or is removed, those copies follow it. Before it copies, it
/// records every fingerprint a copy may then hold as pending, so a retry
/// after a failure part way still knows the copies it gave from a key the
/// user saved for one community.
fn give_old_key(store: &dyn KeyStore, accounts: &BTreeSet<String>) -> Result<(), String> {
    let old = store.read(KEY_ACCOUNT)?;
    let now = fingerprint(old.as_ref().map(|key| key.as_str()));
    let recorded = store.read(ADOPTED_ACCOUNT)?;
    let mut given: BTreeSet<String> = match recorded.as_ref().map(|r| r.as_str()) {
        None => BTreeSet::new(),
        Some(last) if last == now => return Ok(()),
        Some(last) => match last.strip_prefix(PENDING) {
            Some(list) => list
                .split(',')
                .filter(|each| !each.is_empty())
                .map(str::to_owned)
                .collect(),
            None => BTreeSet::from([last.to_owned()]),
        },
    };
    let earlier = given.clone();
    given.insert(now.clone());
    store.replace(
        ADOPTED_ACCOUNT,
        &format!(
            "{PENDING}{}",
            given.iter().cloned().collect::<Vec<_>>().join(",")
        ),
    )?;
    for account in accounts {
        let copy = store.read(account)?;
        let ours = match &copy {
            None => true,
            Some(copy) => earlier.contains(&fingerprint(Some(copy.as_str()))),
        };
        match (&old, ours) {
            (_, false) => {}
            (Some(key), true) => store.replace(account, key)?,
            (None, true) if copy.is_some() => store.clear(account)?,
            (None, true) => {}
        }
    }
    store.replace(ADOPTED_ACCOUNT, &now)
}

/// Marks a recorded adoption still under way: the fingerprints after it,
/// comma-separated, are those its copies may hold.
const PENDING: &str = "pending:";

/// A key's SHA-256 in hex, or `none`: enough to tell that the old key
/// changed without saving it twice.
fn fingerprint(key: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    key.map_or_else(
        || "none".to_owned(),
        |key| {
            Sha256::digest(key.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect()
        },
    )
}

/// Deletes every saved key for Sign out's erase, which runs before any
/// `JevHost` exists: the old device-wide key under both services first, so no
/// later `adopt` can give it out again, then the adoption record, then each
/// community's key. Deleting no key succeeds.
pub(crate) fn erase() -> Result<(), String> {
    erase_from(&OsKeyStore, || OsKeyStore.communities())
}

/// `erase` over `store`, with `communities` listing the community accounts.
/// A failure stops it; the next launch's erase starts over.
fn erase_from(
    store: &dyn KeyStore,
    communities: impl FnOnce() -> Result<Vec<String>, String>,
) -> Result<(), String> {
    store.clear(KEY_ACCOUNT)?;
    store.clear(ADOPTED_ACCOUNT)?;
    for account in communities()? {
        store.clear(&account)?;
    }
    Ok(())
}

/// The OS credential store: the login Keychain on macOS, the Secret Service on
/// Linux and the Credential Manager on Windows.
struct OsKeyStore;

#[cfg(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(test)
))]
fn decode(bytes: Zeroizing<Vec<u8>>) -> Result<Option<Zeroizing<String>>, String> {
    let text = std::str::from_utf8(&bytes).map_err(|_| "The saved key is damaged".to_string())?;
    let key = text.trim();
    Ok((!key.is_empty()).then(|| Zeroizing::new(key.to_owned())))
}

/// Delete the key under both services, the previous one first, stopping at a
/// failure: reads copy it while the current one is absent, so deleting the
/// current one first could let a read bring the key back.
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux", test))]
fn clear_with<E>(delete: impl FnMut(&str) -> Result<(), E>) -> Result<(), E> {
    [PREVIOUS_KEY_SERVICE, KEY_SERVICE]
        .into_iter()
        .try_for_each(delete)
}

#[cfg(all(
    any(target_os = "macos", target_os = "windows", target_os = "linux"),
    not(test)
))]
mod platform {
    use super::*;
    use buzz_credential_store::{self as credentials, Error};
    fn error(error: Error) -> String {
        match error {
            Error::Denied if cfg!(target_os = "macos") => {
                "Keychain access was denied. Allow access and retry"
            }
            Error::Denied => "Secure storage access was denied. Allow access and retry",
            Error::Busy => "Another Buzz app is using secure storage. Retry shortly",
            Error::Corrupt | Error::Ambiguous => "The saved key is damaged",
            _ if cfg!(target_os = "macos") => "The Keychain is unavailable",
            _ => "Secure storage is unavailable. Unlock it and retry",
        }
        .into()
    }
    impl KeyStore for OsKeyStore {
        fn read(&self, account: &str) -> Result<Option<Zeroizing<String>>, String> {
            let find = |service| match credentials::read(service, account) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(Error::Absent) => Ok(None),
                Err(e) => Err(e),
            };
            // Only the old device-wide key may still be under the service
            // before 1.0.
            if account != KEY_ACCOUNT {
                return find(KEY_SERVICE).map_err(error)?.map_or(Ok(None), decode);
            }
            credentials::read_or_copy(
                || find(KEY_SERVICE),
                || credentials::copy(PREVIOUS_KEY_SERVICE, KEY_SERVICE, KEY_ACCOUNT),
            )
            .map_err(error)?
            .map_or(Ok(None), decode)
        }
        fn replace(&self, account: &str, key: &str) -> Result<(), String> {
            credentials::replace(KEY_SERVICE, account, key.as_bytes()).map_err(error)
        }
        fn clear(&self, account: &str) -> Result<(), String> {
            let delete = |service: &str| match credentials::delete(service, account) {
                Ok(()) | Err(Error::Absent) => Ok(()),
                Err(e) => Err(error(e)),
            };
            if account != KEY_ACCOUNT {
                return delete(KEY_SERVICE);
            }
            clear_with(delete)
        }
    }
    impl OsKeyStore {
        /// The accounts of every community's saved key. A debug build's
        /// development credential helper serves exact items only and can't
        /// list, so there this finds none and those keys stay; failing
        /// instead would stop every launch at Sign out's erase.
        pub(super) fn communities(&self) -> Result<Vec<String>, String> {
            if cfg!(all(target_os = "macos", debug_assertions))
                && std::env::var_os("BUZZ_DEV_CREDENTIAL_HELPER").is_some()
            {
                return Ok(Vec::new());
            }
            match credentials::list(KEY_SERVICE, &format!("{KEY_ACCOUNT}:")) {
                Ok(accounts) => Ok(accounts),
                Err(Error::Absent) => Ok(Vec::new()),
                Err(e) => Err(error(e)),
            }
        }
    }
}

// Native tests never touch an OS credential store.
#[cfg(any(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    test
))]
impl KeyStore for OsKeyStore {
    fn read(&self, _account: &str) -> Result<Option<Zeroizing<String>>, String> {
        Err("Secure storage is not available here".into())
    }
    fn replace(&self, _account: &str, _key: &str) -> Result<(), String> {
        Err("Secure storage is not available here".into())
    }
    fn clear(&self, _account: &str) -> Result<(), String> {
        Err("Secure storage is not available here".into())
    }
}

#[cfg(any(
    not(any(target_os = "macos", target_os = "windows", target_os = "linux")),
    test
))]
impl OsKeyStore {
    fn communities(&self) -> Result<Vec<String>, String> {
        Err("Secure storage is not available here".into())
    }
}

#[tauri::command]
pub(crate) async fn jev_classifier_status(
    host: tauri::State<'_, JevHost>,
    community: String,
) -> Result<bool, String> {
    host.configured(&community).await
}

#[tauri::command]
pub(crate) async fn jev_classifier_set_key(
    host: tauri::State<'_, JevHost>,
    community: String,
    key: String,
) -> Result<(), String> {
    let key = Zeroizing::new(key);
    host.set(&community, &key).await
}

#[tauri::command]
pub(crate) async fn jev_classifier_clear_key(
    host: tauri::State<'_, JevHost>,
    community: String,
) -> Result<(), String> {
    host.clear(&community).await
}

#[tauri::command]
pub(crate) async fn jev_classifier_adopt(
    host: tauri::State<'_, JevHost>,
    communities: Vec<String>,
) -> Result<(), String> {
    host.adopt(&communities).await
}

#[cfg(test)]
#[path = "jev_tests.rs"]
mod tests;
