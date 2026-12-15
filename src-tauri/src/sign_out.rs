//! Sign out of Buzz. The command only records intent in a marker outside app
//! data and restarts, which stops agents. The next launch, holding alone the lock for
//! its key (and, for a wipe, the lock every Buzz shares), does every deletion before any window, service or identity read:
//! agent keys (when asked), the wipe, then the human key. Each step is safe to
//! repeat; any failure keeps the marker and Buzz exits, so the next launch retries.
//! An erase also waits for every agent's supervisor to let go of its ownership lock.
//! Finishing first advances a record beside the marker that is never removed, so
//! a running copy can tell a sign-out finished while it let go of its locks.
//! The accompanying intent names the storage and plugin home, so any launch
//! sharing its record can finish it. Only the native marker authorizes deletion. The
//! marker is staged beside the intent and renamed into place. If it is still
//! staged, a later sign-out's count cannot prove this erase ran.
use buzzodz_plugins::secret_vault;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

const FAILED: &str = "Sign out of Buzz didn't finish. Open Buzz again to retry.";
const BUSY: &str = "Another Buzz window using this sign-in is still open. Quit it, then open Buzz again to finish signing out.";
const BUSY_ALL: &str =
    "Another Buzz window is still open. Quit every Buzz window, then open Buzz again to finish erasing.";
const OTHERS: &str =
    "Quit every other Buzz window using this sign-in, then sign out again. Nothing was removed.";
const OTHERS_ALL: &str =
    "Quit every other Buzz window, then sign out and erase again. Nothing was removed.";
const SIGNING_OUT: &str = "Buzz is signing out in another window. Open Buzz again in a moment.";
const PENDING_ELSEWHERE: &str =
    "Another copy of Buzz is still signing out. Open it to finish, then try again.";
const UNKNOWN_OWNER: &str = "Couldn't confirm who is signed in; nothing was removed. Try again.";
const INCOMPATIBLE: &str =
    "A different sign-out from another version of Buzz is also pending; nothing was removed.";
const ERASE_INTERRUPTED: &str = "Another sign-out interrupted your erase. Some data may remain. \
    Buzz kept newer data safe. Open Buzz again and choose Sign out and erase to finish erasing.";
const UNCHECKED: &str =
    "Buzz couldn't check whether a sign-out is still pending. Open Buzz again to retry.";
const UNREADABLE: &str = "Buzz couldn't read a pending sign-out, so it can't start safely. \
    Nothing was removed. Open the newest Buzz you've used, or ask for help before changing any files.";
const NOT_PREPARED: &str = "Couldn't prepare sign out; nothing was removed. Try again.";
const FENCED: &str = "Buzz had to quit to sign out safely. Open Buzz again to continue.";
const AGENT_STOPPING: &str =
    "Erasing didn't finish because an agent is still stopping; nothing was removed. Open Buzz again to retry.";
const ALREADY: &str = "Buzz is already signing out.";
const LINKED: &str = "Erasing is unavailable because a Buzz storage folder is a link or couldn't be checked; nothing was removed";
const DEV_WIPE: &str = "Erasing is unavailable in development builds because they share agent keys with the installed Buzz";
const LEFT: &str = "Signed out, but some saved plugin credentials may not have been removed. \
    Buzz won't try again; signing in again or restoring their storage could make them usable.";
const OWED: &str = "Signed out, but some saved plugin credentials couldn't be removed. \
    Buzz will try again each time it opens; until then they stay unavailable.";
pub(crate) mod legacy_identifier;
mod recorded;
// TEMPORARY agents rename: remove after 2026-10-18; see the migration module.
pub(crate) mod migrate_agents;
/// App data folder holding the current Agents identities.
pub(crate) const AGENTS: &str = "agents";
pub(crate) const OLD_AGENTS: &str = "agent-controller";
/// One lock per running agent, held by its supervisor until the agent has
/// stopped, even after Buzz exits. Shared by every Buzz, under the user data folder.
pub(crate) const AGENT_OWNERSHIP: &str = "dev.local.buzz.agent-ownership";
/// What kept agents need to be identified and start again, by app data folder:
/// the Agents list, and the earlier system's list and defaults to port from.
/// Their keys live in the keychain. Anything else in these folders (hosting
/// locks, saved logins, logs, run folders, and whatever is added later) is wiped.
const KEPT: Kept = &[
    (
        AGENTS,
        &[
            "identities.json",
            buzz_agent_controller::JOINED,
            "protection.json",
        ],
    ),
    (migrate_agents::LEGACY, &["identities.json"]),
    (OLD_AGENTS, &["agents.json", "defaults.json"]),
];
/// The children a wiped folder keeps, each with the files it keeps.
type Kept = &'static [(&'static str, &'static [&'static str])];
/// Held shared by every Buzz and alone only to wipe or move legacy storage.
/// Named for the storage every Buzz shares whatever its identifier: the default
/// plugin folder and the fixed agent key service. It keeps the legacy identifier
/// so builds from before 1.0 and later ones exclude each other.
const LOCK: &str = ".dev.local.buzz.foundation.instance.lock";
/// How long a launch waits for an exiting or signing-out instance to let go.
const WAIT: Duration = if cfg!(test) {
    Duration::from_secs(1)
} else {
    Duration::from_secs(10)
};

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Choices {
    wipe: bool,
    remove_agents: bool,
}

/// The marker, the shared instance lock and the folders a wipe clears, resolved like Tauri's app paths.
pub(crate) struct Paths {
    marker: PathBuf,
    /// Grows by one byte each time a sign-out of this key store finishes. Named,
    /// like the key lock, for the key store alone: copies with any identifier
    /// share the key, and the record carries no choices.
    finished: PathBuf,
    lock: PathBuf,
    /// Held shared by every Buzz using this human key store, alone to sign out of it.
    key_lock: PathBuf,
    /// Agent ownership locks; an erase waits until none is held.
    ownership: PathBuf,
    pub(crate) app_data: PathBuf,
    backups: PathBuf,
    /// Other app-owned folders: local data and WebView storage, caches.
    others: Vec<PathBuf>,
    /// Saved relay images, inside the caches.
    media: PathBuf,
    /// Storage the legacy identifier left, each with where it goes.
    moves: Vec<(PathBuf, PathBuf)>,
    /// Where a first development launch copies the installed app's folders, app data last.
    seeds: Vec<PathBuf>,
    identifier: String,
    /// The human key store this storage signs out of.
    service: String,
    /// The paired-tools approval's account, named for the app data path.
    pub(crate) pairing: String,
    /// Federated sessions' index, beside app data.
    pub(crate) federated: PathBuf,
    /// The ID of the plugin home this launch's plugins use, or why it can't be
    /// found. Its credentials are optional: damage there disables them only.
    home: Result<String, secret_vault::Error>,
    /// This data folder and key store's sign-out record, or why it can't be
    /// found. Unavailable is never absence: a sign-out may be pending there.
    custodian: Result<secret_vault::Custodian, secret_vault::Error>,
    vault_keys: Arc<dyn secret_vault::Keys>,
    /// The installed build's sign-out record: a development build's first
    /// launch copies nothing while a sign-out is pending there.
    release: Result<secret_vault::Custodian, secret_vault::Error>,
}
/// One marker per key store, so a debug launch never acts on a release sign-out.
fn marker_name(identifier: &str, service: &str) -> String {
    format!(".{identifier}--{service}.sign-out-pending")
}
fn finished_name(service: &str) -> String {
    format!(".{service}.sign-outs-finished")
}
/// How many sign-outs of this key store have finished; absent is none.
fn finished(path: &Path) -> std::io::Result<u64> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(0),
        Ok(meta) if meta.is_file() => Ok(meta.len()),
        Ok(_) => Err(std::io::Error::other("invalid sign-out count")),
        Err(error) => Err(error),
    }
}
/// Named for the key store alone: copies with different identifiers can share a key.
fn key_lock_name(service: &str) -> String {
    format!(".{service}.instance.lock")
}
impl Paths {
    pub(crate) fn resolve(identifier: &str) -> Option<Self> {
        let data = dirs::data_dir()?;
        let app_data = data.join(identifier);
        let cache = dirs::cache_dir()?.join(identifier);
        let media = cache.join(crate::relay::MEDIA_CACHE_DIR);
        let mut others = vec![dirs::data_local_dir()?.join(identifier), cache];
        #[cfg(target_os = "macos")]
        others.push(dirs::home_dir()?.join("Library/WebKit").join(identifier));
        others.retain(|path| *path != app_data);
        others.dedup();
        let build = secret_vault::Build::current();
        let home = buzzodz_plugins::env_home(Some(app_data.clone()))?;
        Some(Self {
            marker: data.join(marker_name(identifier, buzz_credential_store::HUMAN_STORE)),
            finished: data.join(finished_name(buzz_credential_store::HUMAN_STORE)),
            lock: data.join(LOCK),
            key_lock: data.join(key_lock_name(buzz_credential_store::HUMAN_STORE)),
            ownership: data.join(AGENT_OWNERSHIP),
            pairing: crate::host_mcp::pairing::account_id(&app_data),
            federated: crate::federated_identity::store::root_in(&data),
            app_data,
            backups: crate::nsec_backup_choice::root()?,
            others,
            media,
            moves: legacy_identifier::moves(identifier)?,
            seeds: legacy_identifier::seeds(identifier)?,
            identifier: identifier.to_owned(),
            service: buzz_credential_store::HUMAN_STORE.to_owned(),
            home: secret_vault::home_id(&home),
            custodian: secret_vault::Custodian::new(
                &data,
                buzz_credential_store::HUMAN_STORE,
                build,
            ),
            vault_keys: Arc::new(secret_vault::OsKeys(build)),
            release: secret_vault::Custodian::new(
                &data,
                buzz_credential_store::human_store(false),
                secret_vault::Build::Release,
            ),
        })
    }
    fn custodian(&self) -> Result<&secret_vault::Custodian, secret_vault::Error> {
        self.custodian.as_ref().map_err(Clone::clone)
    }
    /// Each wiped folder, and the children it keeps (the agent registries) unless agents go too.
    fn targets(&self, choices: Choices) -> Vec<(&Path, Kept)> {
        let kept = if choices.remove_agents { &[] } else { KEPT };
        std::iter::once((self.app_data.as_path(), kept))
            .chain(self.others.iter().map(|path| (path.as_path(), &[] as Kept)))
            .chain(std::iter::once((self.backups.as_path(), &[] as Kept)))
            .collect()
    }
    /// The wipe never deletes through a link: every folder it moves, opens or
    /// removes, its trash and the kept registries must be a real folder or absent.
    fn unlinked(&self, choices: Choices) -> std::io::Result<()> {
        if choices.remove_agents {
            for (registry, _) in KEPT {
                real_dir(&self.app_data.join(registry))?;
            }
        }
        if !choices.wipe {
            return Ok(());
        }
        // This target is outside app data; refuse links in its shared parents too.
        for parent in self.backups.ancestors().take(3) {
            real_dir(parent)?;
        }
        for (path, kept) in self.targets(choices) {
            for path in [path.to_owned(), trash(path)] {
                if real_dir(&path)? {
                    for (child, _) in kept {
                        real_dir(&path.join(child))?;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Whether `path` is a real folder; absent is `false`. A link, anything else
/// or failing to look is an error, never absence.
fn real_dir(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(std::io::Error::other(format!(
            "{} is a link or not a folder",
            path.display()
        ))),
    }
}

/// Every running Buzz holds both locks shared. Signing out needs this key's lock
/// alone, so no copy using the key runs; a wipe also needs the all-Buzz lock
/// alone, so no copy using shared storage runs. Locks are taken key first, then
/// all-Buzz, and released in reverse, never waiting while holding one alone.
/// `started` admits one sign-out per instance: after it commits, Buzz restarts
/// or exits, so it is never cleared. `seen` is the finished record at launch: a
/// change means a sign-out finished while this instance let go of its locks.
/// The native location's custody count fences a concurrent sign-out there too.
pub(crate) struct Instance {
    locks: Mutex<Locks>,
    marker: PathBuf,
    finished: PathBuf,
    seen: u64,
    started: AtomicBool,
    custodian: secret_vault::Custodian,
    /// The plugin home's ID, `None` where it can't be found.
    home: Option<String>,
    custody: Option<u64>,
    warning: Option<&'static str>,
}
struct Locks {
    key: File,
    all: File,
}
// `File` locking is Rust 1.89; credential-store and plugin-manager already need it.
#[allow(clippy::incompatible_msrv)]
impl Instance {
    /// What to say once Buzz is up, if anything.
    pub(crate) fn warning(&self) -> Option<&'static str> {
        self.warning
    }
    /// The plugin home, native location and finished count this launch's
    /// saved credentials stay fixed to, `None` where they couldn't be read,
    /// or a sign-out this launch finished or tried may have left some behind.
    pub(crate) fn credentials(&self) -> Option<(String, secret_vault::Custodian, u64)> {
        if self.warning.is_some() {
            return None;
        }
        Some((self.home.clone()?, self.custodian.clone(), self.custody?))
    }
    /// Admit this instance's one sign-out, holding the locks it needs alone.
    fn begin(&self, choices: Choices) -> Result<(), Failure> {
        if self.started.swap(true, Ordering::SeqCst) {
            return Err(refuse(ALREADY));
        }
        let locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = locks.key.unlock() {
            return Err(lost(error));
        }
        if locks.key.try_lock().is_err() {
            handoff();
            return Err(self.share(&locks, false, OTHERS));
        }
        if choices.wipe {
            if let Err(error) = locks.all.unlock() {
                return Err(lost(error));
            }
            if locks.all.try_lock().is_err() {
                if let Err(error) = locks.key.unlock() {
                    return Err(lost(error));
                }
                handoff();
                return Err(self.share(&locks, true, OTHERS_ALL));
            }
        }
        Ok(())
    }
    /// Withdraw a sign-out that committed nothing, returning why.
    fn abort(&self, choices: Choices, failure: Failure) -> Failure {
        let locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        let released = if choices.wipe {
            locks.all.unlock()
        } else {
            Ok(())
        };
        match released.and_then(|()| locks.key.unlock()) {
            Ok(()) => self.share(&locks, choices.wipe, &failure.message),
            Err(error) => lost(error),
        }
    }
    /// Share the unlocked key lock again, and the all-Buzz lock when
    /// `all` was let go too. Another process may have committed, or even
    /// finished, a sign-out meanwhile; only with neither can this instance carry on.
    fn share(&self, locks: &Locks, all: bool, message: &str) -> Failure {
        // Bounded: a stuck owner must not hang the refusal; not sharing again means exiting.
        if !wait_for(|| locks.key.try_lock_shared())
            || (all && !wait_for(|| locks.all.try_lock_shared()))
        {
            return fenced();
        }
        let changed = self
            .marker
            .try_exists()
            .and_then(|pending| Ok(pending || finished(&self.finished)? != self.seen));
        let signed_out = self
            .custodian
            .pending()
            .map(|pending| pending.is_some() || self.custodian.custody().ok() != self.custody);
        match (changed, signed_out) {
            (Ok(false), Ok(false)) => {
                self.started.store(false, Ordering::SeqCst);
                refuse(message)
            }
            (Err(error), _) => lost(error),
            (_, Err(error)) => {
                eprintln!("buzz: plugin credential lock: {error:?}");
                fenced()
            }
            _ => fenced(),
        }
    }
}
fn lost(error: std::io::Error) -> Failure {
    eprintln!("buzz: instance lock: {error}");
    fenced()
}
// Test seam: runs wherever ownership is briefly let go, and after the first
// failed attempt to take it while waiting.
#[cfg(test)]
thread_local!(static HANDOFF: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default());
fn handoff() {
    #[cfg(test)]
    if let Some(gap) = HANDOFF.take() {
        gap();
    }
}
fn wait_for<E>(mut attempt: impl FnMut() -> Result<(), E>) -> bool {
    let start = Instant::now();
    loop {
        if attempt().is_ok() {
            return true;
        }
        if start.elapsed() >= WAIT {
            return false;
        }
        handoff();
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A pending erase's agent cleanup: the old agents' keys, then each registry's
/// own environment variables and keys, while the registry still names them.
/// A failure leaves the marker, so the next launch retries.
pub(crate) fn remove_local_agents(
    app_data: &Path,
    credentials: &dyn buzz_agent_controller::Credentials,
    env: &dyn Fn(&str) -> Box<dyn crate::claude_key::KeyStore>,
) -> Result<(), String> {
    let old = app_data.join(OLD_AGENTS);
    if old
        .try_exists()
        .map_err(|error| format!("check agent registry: {error}"))?
    {
        buzz_agent_controller::delete_local_agent_keys(old, credentials)?;
    }
    // The pending erase runs before the temporary startup migration.
    for folder in [AGENTS, migrate_agents::LEGACY] {
        let agents =
            buzz_agent_controller::AppAgents::open(app_data.join(folder).join("identities.json"));
        crate::agent_env::forget_registry(&agents, env)?;
        agents.delete_keys(credentials)?;
    }
    Ok(())
}

/// Run before any window or identity read. A later startup error must also
/// report any credential cleanup that finished with leftovers.
pub(crate) fn boot(
    paths: &Paths,
    mut remove_agent_keys: impl FnMut(&Path) -> Result<(), String>,
    mut remove_key: impl FnMut(&Paths) -> Result<(), String>,
) -> Result<Instance, String> {
    let mut startup = Startup {
        launch: paths,
        remove_agent_keys: &mut remove_agent_keys,
        remove_key: &mut remove_key,
        warning: None,
    };
    startup
        .open()
        .map_err(|error| with_warning(error, startup.warning))
}

pub(crate) fn with_warning(error: String, warning: Option<&str>) -> String {
    match warning {
        Some(warning) => format!("{error}\n\n{warning}"),
        None => error,
    }
}

struct Startup<'a> {
    launch: &'a Paths,
    remove_agent_keys: &'a mut dyn FnMut(&Path) -> Result<(), String>,
    remove_key: &'a mut dyn FnMut(&Paths) -> Result<(), String>,
    warning: Option<&'static str>,
}

#[allow(clippy::incompatible_msrv)] // File locking, as in Instance.
impl Startup<'_> {
    fn open(&mut self) -> Result<Instance, String> {
        let paths = self.launch;
        let custodian = paths.custodian().map_err(unchecked)?;
        data_folder(paths)?;
        let locks = Locks::open(paths)?;
        // Finish recorded storage before a migration can move or copy it.
        self.replay(custodian)?;
        legacy_identifier::migrate(
            &paths.moves,
            &paths.seeds,
            &paths.release,
            &locks.all,
            &paths.ownership,
        )?;
        loop {
            // Recheck under shared locks. Another copy might have committed
            // while we were migrating or handing back the exclusive locks.
            if !wait_for(|| locks.key.try_lock_shared())
                || !wait_for(|| locks.all.try_lock_shared())
            {
                return Err(SIGNING_OUT.into());
            }
            let recorded = pending_intent(custodian)?.is_some();
            let marker = pending(&paths.marker)?;
            if !recorded && marker.is_none() {
                break;
            }
            locks.release(true)?;
            if recorded {
                self.replay(custodian)?;
            } else if let Some(choices) = marker {
                self.recover(paths, custodian, choices, None)?;
                handoff();
            }
        }
        // Retry what earlier sign-outs here couldn't delete. What stays owed
        // stays unavailable, so this never removes anything saved since.
        if let Err(error) = custodian.settle(paths.vault_keys.as_ref()) {
            eprintln!("buzz: owed saved plugin credentials weren't removed: {error:?}");
        }
        migrate_agents::migrate(paths, &locks.all)?;
        Ok(Instance {
            marker: paths.marker.clone(),
            finished: paths.finished.clone(),
            seen: finished(&paths.finished).map_err(failed)?,
            started: AtomicBool::new(false),
            custodian: custodian.clone(),
            home: paths.home.as_ref().ok().cloned(),
            // `None` where it can't be read: saved credentials are then
            // unavailable, but Buzz still runs.
            custody: custodian.custody().ok(),
            warning: self.warning,
            locks: Mutex::new(locks),
        })
    }

    /// It must not open over a failed native step.
    fn replay(&mut self, slot: &secret_vault::Custodian) -> Result<(), String> {
        while let Some(intent) = pending_intent(slot)? {
            let (recorded, before) = recorded_owed(self.launch, slot, &intent)?;
            self.recover(&recorded, slot, intended(&intent), Some((&intent, before)))?;
            handoff();
        }
        Ok(())
    }

    /// A launch decides under the recorded storage's locks. A change while waiting restarts discovery with the right locks.
    fn recover(
        &mut self,
        paths: &Paths,
        slot: &secret_vault::Custodian,
        choices: Choices,
        record: Option<(&secret_vault::Intent, u64)>,
    ) -> Result<(), String> {
        let locks = Locks::open(paths)?;
        locks.exclusive(choices.wipe)?;
        if pending_intent(slot)?.as_ref() != record.map(|(intent, _)| intent) {
            return locks.release(choices.wipe);
        }
        let marker = pending(&paths.marker)?;
        if let Some((intent, before)) = record {
            let staged = staged_marker(slot);
            let prepared = pending(&staged)?;
            let count = finished(&paths.finished).map_err(failed)?;
            if count < before || prepared.is_some_and(|found| found != choices) {
                return Err(UNREADABLE.into());
            }
            // Stable can finish a sign-out or start its own while ours is
            // still staged. Its later marker belongs to the local launch loop,
            // with its own folders and locks, never this older cleanup.
            let superseded = count > before || (prepared.is_some() && marker.is_some());
            if superseded {
                if marker.is_some() && paths.marker != self.launch.marker {
                    return Err(PENDING_ELSEWHERE.into());
                }
            } else {
                match marker {
                    Some(found) if found != choices => return Err(INCOMPATIBLE.into()),
                    Some(_) => {}
                    None if prepared.is_some() => {
                        publish_marker(&staged, &paths.marker).map_err(failed)?;
                    }
                    None => return Err(UNREADABLE.into()),
                }
                if choices.wipe {
                    agents_stopped(&paths.ownership)?;
                }
            }
            self.complete(paths, slot, intent, (!superseded).then_some(choices))
                .map_err(cleanup_failed)?;
            if superseded && prepared.is_some() {
                // An older build never saw this request. Retire its credential
                // work, but never run an old erase over a later sign-in.
                if let Err(error) = missing(fs::remove_file(&staged)) {
                    eprintln!("buzz: could not remove inactive sign-out preparation: {error}");
                }
                if choices.wipe {
                    return Err(ERASE_INTERRUPTED.into());
                }
            }
        } else if marker == Some(choices) {
            if choices.wipe {
                agents_stopped(&paths.ownership)?;
                // A Buzz without saved plugin credentials recorded no intent.
                // Its erase names no owner and needs none.
                let home = paths.home.as_deref().unwrap_or_default();
                let left = remove_credentials(slot, paths.vault_keys.as_ref(), home, None);
                self.warning = left.or(self.warning);
            }
            finish(
                paths,
                choices,
                &mut *self.remove_agent_keys,
                &mut *self.remove_key,
            )
            .map_err(cleanup_failed)?;
        }
        locks.release(choices.wipe)
    }
}

fn cleanup_failed(error: String) -> String {
    eprintln!("buzz: sign out did not finish: {error}");
    FAILED.to_owned()
}

#[allow(clippy::incompatible_msrv)] // File locking, as in Instance.
impl Locks {
    fn open(paths: &Paths) -> Result<Self, String> {
        Ok(Self {
            key: open_lock(&paths.key_lock)?,
            all: open_lock(&paths.lock)?,
        })
    }

    fn exclusive(&self, wipe: bool) -> Result<(), String> {
        let mut busy = BUSY;
        let mut released = Ok(());
        let taken = wait_for(|| {
            busy = BUSY;
            self.key.try_lock().map_err(|_| ())?;
            if wipe && self.all.try_lock().is_err() {
                busy = BUSY_ALL;
                // Never wait holding the key alone. Stop if it can't be released.
                released = self.key.unlock();
                if released.is_ok() {
                    return Err(());
                }
            }
            Ok(())
        });
        released.map_err(failed)?;
        if !taken {
            return Err(busy.into());
        }
        Ok(())
    }

    fn release(&self, all: bool) -> Result<(), String> {
        if all {
            self.all.unlock().map_err(failed)?;
        }
        self.key.unlock().map_err(failed)
    }
}

/// A first launch may find no user-data folder yet; the locks live in it.
fn data_folder(paths: &Paths) -> Result<(), String> {
    match paths.lock.parent() {
        Some(data) => fs::create_dir_all(data).map_err(|error| {
            eprintln!("buzz: could not create user data folder: {error}");
            FAILED.to_owned()
        }),
        None => Ok(()),
    }
}
fn open_lock(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|error| {
            eprintln!("buzz: could not open instance lock: {error}");
            FAILED.to_owned()
        })
}
fn unchecked(error: secret_vault::Error) -> String {
    eprintln!("buzz: can't check for a pending sign-out: {error:?}");
    UNCHECKED.to_owned()
}
fn failed(error: std::io::Error) -> String {
    eprintln!("buzz: instance lock: {error}");
    FAILED.to_owned()
}

/// Only the originating data folder can authorize its recorded cleanup.
fn recorded_owed(
    paths: &Paths,
    slot: &secret_vault::Custodian,
    intent: &secret_vault::Intent,
) -> Result<(Paths, u64), String> {
    serde_json::from_str::<recorded::Cleanup>(intent.cleanup.json())
        .map_err(|_| "malformed sign-out cleanup")
        .and_then(|cleanup| {
            let recorded = paths.recorded(&intent.identifier, &cleanup)?;
            match recorded.custodian() {
                Ok(found) if found == slot => Ok((recorded, cleanup.finished_before)),
                _ => Err("another data folder's sign-out"),
            }
        })
        .map_err(|error| {
            eprintln!("buzz: pending sign-out refused: {error}");
            UNREADABLE.to_owned()
        })
}

/// The sign-out pending in `slot`. Unknown, never absent, where it can't be read.
fn pending_intent(slot: &secret_vault::Custodian) -> Result<Option<secret_vault::Intent>, String> {
    match slot.pending() {
        Ok(None) => Ok(None),
        Ok(Some(Some(intent))) => Ok(Some(intent)),
        Ok(Some(None)) => {
            eprintln!("buzz: a pending sign-out is unreadable or untrusted");
            Err(UNREADABLE.into())
        }
        Err(error) => {
            eprintln!("buzz: sign out did not finish: {error}");
            Err(FAILED.to_owned())
        }
    }
}

fn intended(owed: &secret_vault::Intent) -> Choices {
    Choices {
        wipe: owed.wipe,
        remove_agents: owed.remove_agents,
    }
}
impl Startup<'_> {
    /// Retire the intent last. Only a completed cleanup with leftovers needs
    /// a warning. Required failures keep the intent for the next launch.
    fn complete(
        &mut self,
        paths: &Paths,
        slot: &secret_vault::Custodian,
        owed: &secret_vault::Intent,
        native: Option<Choices>,
    ) -> Result<(), String> {
        // This native location's apps are held off by the locks taken, so
        // no credential is used meanwhile.
        let keys = paths.vault_keys.as_ref();
        let warning = match (&owed.home, &owed.owner, owed.wipe) {
            (Some(home), _, true) => remove_credentials(slot, keys, home, None),
            (Some(home), Some(owner), false) => remove_credentials(slot, keys, home, Some(owner)),
            (Some(_), None, false) => None,
            // Named none, because its plugin home couldn't be found then, so
            // nothing says which home's credentials remain.
            (None, ..) => {
                eprintln!("buzz: saved plugin credentials may remain: no plugin home recorded");
                Some(LEFT)
            }
        };
        if let Some(choices) = native {
            finish(
                paths,
                choices,
                &mut *self.remove_agent_keys,
                &mut *self.remove_key,
            )?;
        }
        // The native step already removed both keys. Acknowledge it here, even
        // when this launch uses another folder, before allowing any new sign-in.
        let count = finished(&paths.finished).map_err(failed)?;
        reconcile_sign_outs(&paths.finished, count, || Ok(()), sync_folder)?;
        slot.advance_custody()
            .map_err(|error| format!("record the finished sign-out: {error}"))?;
        slot.retire()
            .map_err(|error| format!("remove the sign-out record: {error}"))?;
        if warning.is_some() {
            self.warning = warning;
        }
        Ok(())
    }
}

/// Delete `owner`'s saved credentials for the plugin home `home` at `slot`, or
/// every identity's under every plugin home when none. One that can't be
/// deleted is owed before the sign-out's record goes: it stays unavailable
/// and every launch retries.
/// Returns what to tell the user, if anything.
fn remove_credentials(
    slot: &secret_vault::Custodian,
    keys: &dyn secret_vault::Keys,
    home: &str,
    owner: Option<&str>,
) -> Option<&'static str> {
    let removed = match owner {
        Some(owner) => slot.retire_owner(keys, home, owner),
        None => slot.remove_all(keys),
    };
    let error = removed.err()?;
    eprintln!("buzz: saved plugin credentials couldn't be removed: {error:?}");
    let owed = slot.owe(secret_vault::Leftover {
        home: home.to_owned(),
        owner: owner.map(str::to_owned),
    });
    Some(match owed {
        Ok(()) => OWED,
        // Not recorded, so nothing retries or refuses them.
        Err(error) => {
            eprintln!("buzz: saved plugin credentials may remain: {error:?}");
            LEFT
        }
    })
}

fn sync_folder(folder: &Path) -> std::io::Result<()> {
    if cfg!(unix) {
        File::open(folder)?.sync_all()?;
    }
    Ok(())
}

/// Builds from before 1.0 sign out by deleting the human key under its previous
/// service only, so the copy reads made under the current one outlives it. A
/// record beside the finished one keeps the count this function last saw: when
/// a sign-out finished since, the current key goes too. Runs after `boot`,
/// before any identity read; on failure it records nothing and Buzz exits.
/// Copies launching together share the key lock, so each decides holding the
/// record's own lock alone: one that waited sees the count another recorded,
/// and never deletes a key saved since.
pub(crate) fn forget_signed_out_key(
    instance: &Instance,
    paths: &Paths,
    remove_current_key: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let forget = || {
        // Another copy signed out of the key this one shares, so the next
        // identity here must not see the saved images (see `finish`).
        missing(fs::remove_dir_all(&paths.media))
            .map_err(|error| format!("delete saved images: {error}"))?;
        remove_current_key()
    };
    reconcile_sign_outs(&instance.finished, instance.seen, forget, sync_folder)
}

#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
fn reconcile_sign_outs(
    finished: &Path,
    seen: u64,
    remove_current_key: impl FnOnce() -> Result<(), String>,
    sync_folder: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    use std::io::Write;
    let name = format!(".{}.sign-outs-seen", buzz_credential_store::HUMAN_STORE);
    let [path, lock, staged] =
        ["", ".lock", ".staged"].map(|suffix| finished.with_file_name(format!("{name}{suffix}")));
    let io = |error: std::io::Error| cleanup_failed(format!("{}: {error}", path.display()));
    // A separate lock file, never replaced, so a waiter holds the same one.
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock)
        .map_err(io)?;
    lock.lock().map_err(io)?;
    // Absent, empty or unreadable as a count: start counting from now.
    let recorded = match fs::read(&path) {
        Ok(bytes) => std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| text.trim().parse::<u64>().ok()),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(io(error)),
    };
    if recorded.is_some_and(|recorded| recorded < seen) {
        remove_current_key().map_err(cleanup_failed)?;
    }
    if recorded != Some(seen) {
        // Replaced whole, so an interrupted write leaves the old count.
        File::create(&staged)
            .and_then(|mut file| {
                file.write_all(seen.to_string().as_bytes())?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&staged, &path))
            .map_err(io)?;
    }
    // Durable before any key is saved, as a lost rename would replay this
    // deletion on a newer key. Synced on every launch: a count read back may
    // be one whose sync failed.
    path.parent().map_or(Ok(()), sync_folder).map_err(io)
}

/// An erase deletes storage agents use, so it waits until no supervisor holds an
/// agent's ownership lock. A plain sign-out removes only the human key and skips
/// this: the folder is shared with every Buzz, so another copy's agents would block it.
#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
fn agents_stopped(ownership: &Path) -> Result<(), String> {
    let failed = |error: std::io::Error| {
        eprintln!("buzz: agent ownership: {error}");
        FAILED.to_owned()
    };
    let entries = match fs::read_dir(ownership) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        other => other.map_err(failed)?,
    };
    for entry in entries {
        let path = entry.map_err(failed)?.path();
        if path.extension() != Some("lock".as_ref()) {
            continue;
        }
        // Closing the file releases a lock taken here.
        let file = File::open(&path).map_err(failed)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => return Err(AGENT_STOPPING.into()),
            Err(fs::TryLockError::Error(error)) => return Err(failed(error)),
        }
    }
    Ok(())
}

/// Shown when `boot` fails: no window opens, so nothing recreates wiped storage.
pub(crate) fn exit_with(message: &str) -> ! {
    eprintln!("buzz: {message}");
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("Buzz")
        .set_description(message)
        .show();
    std::process::exit(1)
}

/// Shown from setup, once the event loop runs: a dialog before it would
/// create the macOS application first, without the event handling it needs.
pub(crate) fn warn(message: &str) {
    eprintln!("buzz: {message}");
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title("Buzz")
        .set_description(message)
        .show();
}

fn trash(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".sign-out-trash");
    path.with_file_name(name)
}

fn missing(result: std::io::Result<()>) -> std::io::Result<()> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Move `path` to its trash name, then return its kept children. Resumes an
/// earlier attempt that stopped part-way.
fn move_aside(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if !real_dir(&moved)? {
        real_dir(path)?;
        missing(fs::rename(path, &moved))?;
    }
    for (child, _) in kept {
        if real_dir(&moved.join(child))? && !(real_dir(path)? && real_dir(&path.join(child))?) {
            fs::create_dir_all(path)?;
            fs::rename(moved.join(child), path.join(child))?;
        }
    }
    Ok(())
}

fn move_back(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if !real_dir(&moved)? {
        return Ok(());
    }
    for (child, _) in kept {
        if real_dir(path)? && real_dir(&path.join(child))? {
            real_dir(&moved.join(child))?;
            fs::rename(path.join(child), moved.join(child))?;
        }
    }
    // Only the kept children were returned, so anything else here is unexpected; keep it.
    if real_dir(path)? {
        missing(fs::remove_dir(path))?;
    }
    fs::rename(moved, path)
}

/// Delete `path` except its kept children's kept files, whether it is the
/// original or was recreated.
fn clear(path: &Path, kept: Kept) -> std::io::Result<()> {
    if kept.is_empty() {
        return remove_real_dir(path);
    }
    let children: Vec<&str> = kept.iter().map(|(child, _)| *child).collect();
    clear_except(path, &children)?;
    for (child, files) in kept {
        clear_except(&path.join(child), files)?;
    }
    Ok(())
}

/// Delete a real folder; absent is done, and a link is refused, never followed or unlinked.
fn remove_real_dir(path: &Path) -> std::io::Result<()> {
    if !real_dir(path)? {
        return Ok(());
    }
    missing(fs::remove_dir_all(path))
}

/// Delete `path`'s trash, refusing a link at the trash or a kept child.
fn remove_trash(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if real_dir(&moved)? {
        for (child, _) in kept {
            real_dir(&moved.join(child))?;
        }
    }
    remove_real_dir(&moved)
}

fn clear_except(path: &Path, keep: &[&str]) -> std::io::Result<()> {
    if !real_dir(path)? {
        return Ok(());
    }
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if keep.iter().any(|name| entry.file_name() == *name) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// The pending sign-out's choices, if any. Unreadable or malformed is the
/// message shown before exiting, never absence.
fn pending(marker: &Path) -> Result<Option<Choices>, String> {
    let raw = match fs::read(marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        other => other,
    };
    raw.map_err(|error| error.to_string())
        .and_then(|raw| serde_json::from_slice(&raw).map_err(|e| e.to_string()))
        .map(Some)
        .map_err(|error| {
            eprintln!("buzz: sign out did not finish: {error}");
            FAILED.to_owned()
        })
}

fn finish(
    paths: &Paths,
    choices: Choices,
    remove_agent_keys: impl FnOnce(&Path) -> Result<(), String>,
    remove_key: impl FnOnce(&Paths) -> Result<(), String>,
) -> Result<(), String> {
    // Agent keys go first, while their registries in app data are still in
    // place; nothing is moved until every key is gone, so a registry confirmed
    // absent means it's done. Failing to look is not absence: stop before moving anything.
    paths
        .unlinked(choices)
        .map_err(|error| format!("check wipe folders: {error}"))?;
    if choices.remove_agents {
        remove_agent_keys(&paths.app_data)
            .map_err(|error| format!("remove agent keys: {error}"))?;
    }
    let targets = if choices.wipe {
        paths.targets(choices)
    } else {
        Vec::new()
    };
    let mut moved = Vec::new();
    let mut outcome = Ok(());
    for &(path, kept) in &targets {
        moved.push((path, kept));
        if let Err(error) = move_aside(path, kept) {
            outcome = Err(format!("move {} aside: {error}", path.display()));
            break;
        }
    }
    if outcome.is_ok() {
        // Idempotent: an absent key is success, so a resumed attempt passes here.
        outcome = remove_key(paths);
    }
    if let Err(error) = outcome {
        // Partially moved folders go back; the marker stays so the next launch retries.
        for &(path, kept) in moved.iter().rev() {
            if let Err(undo) = move_back(path, kept) {
                eprintln!("buzz: could not restore {}: {undo}", path.display());
            }
        }
        return Err(error);
    }
    // The key is gone, so nothing is rolled back from here: clear what was moved
    // aside and anything in place now, then the marker.
    for (path, kept) in targets {
        remove_trash(path, kept)
            .and_then(|()| clear(path, kept))
            .map_err(|error| format!("delete wiped {}: {error}", path.display()))?;
    }
    // Saved images are keyed by URL alone and served without the relay, so the
    // next identity on this device would see this one's private images.
    missing(fs::remove_dir_all(&paths.media))
        .map_err(|error| format!("delete saved images: {error}"))?;
    // Persist the completion before removing its marker. A surviving intent
    // must be able to distinguish completion from a missed marker write.
    let mut record = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&paths.finished)
        .map_err(|error| format!("open finished record: {error}"))?;
    std::io::Write::write_all(&mut record, b".")
        .and_then(|()| record.sync_all())
        .and_then(|()| paths.finished.parent().map_or(Ok(()), sync_folder))
        .map_err(|error| format!("record finished: {error}"))?;
    fs::remove_file(&paths.marker).map_err(|error| format!("remove marker: {error}"))
}

/// A refusal the dialog shows. `fenced` means this instance can't continue (its
/// locks or agents are in an unknown state): Buzz exits natively instead, and
/// it never reaches the dialog.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Failure {
    message: String,
    #[serde(skip)]
    fenced: bool,
}
fn refuse(message: &str) -> Failure {
    Failure {
        message: message.into(),
        fenced: false,
    }
}
fn fenced() -> Failure {
    Failure {
        message: FENCED.into(),
        fenced: true,
    }
}

/// Revoke paired tools, commit intent, close signing, then run `shutdown`.
/// Deleting is left to the next launch. The intent names `owner`, who is
/// signed in now, where this launch keeps its storage and its plugin home;
/// it is recorded beside app data, so every copy using it sees it. The
/// launch that finishes it removes that home's credentials at this native
/// location.
/// Its choices then go in the marker too, so an older Buzz opened next still
/// does the local cleanup. Two files can't commit together: a failure between
/// them leaves the intent and a prepared marker only a newer Buzz sees.
async fn prepare<V, S, G>(
    paths: &Paths,
    choices: Choices,
    owner: impl FnOnce() -> Result<(Option<String>, G), String>,
    revoke: impl FnOnce() -> V,
    close: impl FnOnce(),
    shutdown: impl FnOnce() -> S,
) -> Result<(), Failure>
where
    V: Future<Output = Result<(), Failure>>,
    S: Future<Output = Result<(), String>>,
{
    if let Err(error) = paths.unlinked(choices) {
        eprintln!("buzz: sign out refused: {error}");
        return Err(refuse(LINKED));
    }
    let custodian = match paths.custodian() {
        Ok(custodian) => custodian,
        Err(error) => {
            eprintln!("buzz: sign out refused: {error:?}");
            return Err(refuse(NOT_PREPARED));
        }
    };
    // One sign-out at a time: its record is never replaced by another's.
    match custodian.pending() {
        Ok(None) => {}
        Ok(Some(_)) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error:?}");
            return Err(refuse(NOT_PREPARED));
        }
    }
    // Nor is an older Buzz's marker replaced, even one this can't read.
    match fs::symlink_metadata(&paths.marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(_) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    }
    // Recorded whole, so any later launch can finish it: refused here if it couldn't.
    let cleanup = match paths.recording() {
        Ok(cleanup) => cleanup,
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    };
    // A home that can't be found is left out: its credentials are optional.
    let home = match &paths.home {
        Ok(home) => Some(home.clone()),
        Err(error) => {
            eprintln!("buzz: saved plugin credentials may remain: {error:?}");
            None
        }
    };
    // The owner stays signed in until this returns: `fence` holds off every
    // identity change, and a refusal drops it. An erase removes every
    // identity's credentials, so it needs no owner.
    let (owner, _fence) = match owner() {
        Ok((owner, fence)) => (owner, Some(fence)),
        Err(_) if choices.wipe => (None, None),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(UNKNOWN_OWNER));
        }
    };
    let intent = secret_vault::Intent::new(
        choices.wipe,
        choices.remove_agents,
        owner,
        paths.identifier.clone(),
        home,
        cleanup,
    );
    let staged = staged_marker(custodian);
    stage_marker(&staged, choices).map_err(|error| {
        eprintln!("buzz: could not prepare sign-out marker: {error}");
        refuse(NOT_PREPARED)
    })?;
    // Last before the commit, so a refusal above keeps paired tools, and none
    // outlives the intent, even past a crash.
    revoke().await?;
    match custodian.commit(&intent) {
        Ok(true) => {}
        // Another copy committed first, after the check above.
        Ok(false) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: could not record sign-out: {error:?}");
            // Withdrawn only once the intent is known absent. Otherwise it may be
            // recorded, so signing closes while `_fence` still holds identity off.
            return match custodian.pending() {
                Ok(None) => Err(refuse(NOT_PREPARED)),
                _ => {
                    close();
                    Err(fenced())
                }
            };
        }
    }
    // Committed: the key is removed at the next launch, so it signs or pairs nothing more.
    close();
    // The intent stays whatever happens here: a launch may already rely on it.
    if let Err(error) = publish_marker(&staged, &paths.marker) {
        eprintln!("buzz: could not record sign-out for older builds: {error}");
        return Err(fenced());
    }
    shutdown().await.map_err(|error| {
        eprintln!("buzz: agents did not stop: {error}");
        fenced()
    })
}

/// Only the committed intent makes a staged marker actionable. An abandoned
/// preparation is replaced under the key lock on the next attempt.
fn staged_marker(slot: &secret_vault::Custodian) -> PathBuf {
    slot.slot().with_extension("prepared")
}

fn stage_marker(path: &Path, choices: Choices) -> std::io::Result<()> {
    use std::io::Write;
    let folder = path.parent().ok_or(ErrorKind::NotFound)?;
    let mut staged = tempfile::Builder::new()
        .prefix(".sign-out-pending.")
        .tempfile_in(folder)?;
    staged.write_all(&serde_json::to_vec(&choices)?)?;
    staged.as_file().sync_all()?;
    // Committing the intent syncs this same directory before publication.
    staged.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// Rename under the exclusive native lock. Stable sees the same marker as
/// before, and consuming it cannot leave an unpublished request behind.
fn publish_marker(staged: &Path, marker: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
        Ok(_) => return Err(ErrorKind::AlreadyExists.into()),
    }
    fs::rename(staged, marker)?;
    sync_folder(marker.parent().ok_or(ErrorKind::NotFound)?)
}

/// Admit, commit and shut down. A refusal before the marker withdraws; any
/// fenced failure, before or after it, closes signing and goes to `exit`, never
/// to the dialog.
#[allow(clippy::too_many_arguments)]
async fn attempt<V, S, E, G>(
    instance: &Instance,
    paths: &Paths,
    choices: Choices,
    owner: impl FnOnce() -> Result<(Option<String>, G), String>,
    revoke: impl FnOnce() -> V,
    close: impl Fn(),
    shutdown: impl FnOnce() -> S,
    exit: impl FnOnce() -> E,
) -> Result<(), Failure>
where
    V: Future<Output = Result<(), Failure>>,
    S: Future<Output = Result<(), String>>,
    E: Future<Output = Result<(), Failure>>,
{
    let result = match instance.begin(choices) {
        Ok(()) => prepare(paths, choices, owner, revoke, &close, shutdown)
            .await
            .map_err(|failure| {
                if failure.fenced {
                    failure
                } else {
                    instance.abort(choices, failure)
                }
            }),
        Err(failure) => Err(failure),
    };
    match result {
        Err(failure) if failure.fenced => {
            close();
            exit().await
        }
        other => other,
    }
}

/// Tear down as Quit does, however that goes, then explain and exit. Agent
/// processes stop when Buzz exits; a pending erase waits for any ownership lock at launch.
async fn exit_fenced<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), Failure> {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        crate::shut_down(&handle);
        exit_with(FENCED)
    }) {
        eprintln!("buzz: could not reach the main thread: {error}");
        exit_with(FENCED)
    }
    // The dialog waits while the main thread tears down and exits.
    std::future::pending().await
}

/// Why this build can't sign out, if it can't.
fn refusal(
    debug: bool,
    dev_viewer: bool,
    plugin_home: bool,
    wipe: bool,
    remove_agents: bool,
) -> Option<&'static str> {
    if dev_viewer {
        Some("Sign out is unavailable while the development broker supplies your identity")
    } else if remove_agents && !wipe {
        Some("Removing agents is part of erasing this device")
    } else if wipe && debug {
        // Debug builds have their own human key, but share agent keys with the
        // installed app, so only plain sign-out is safe.
        Some(DEV_WIPE)
    } else if wipe && plugin_home {
        Some("Erasing is unavailable while BUZZODZ_HOME moves plugin storage")
    } else {
        None
    }
}

/// Why this build can't sign out with these choices, from its build and environment.
fn current_refusal(wipe: bool, remove_agents: bool) -> Option<&'static str> {
    let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    refusal(
        cfg!(debug_assertions),
        set("BUZZ_DEV_VIEWER"),
        set("BUZZODZ_HOME"),
        wipe,
        remove_agents,
    )
}

/// Why wipe is unavailable here, if it is, so the dialog can say so up front;
/// `sign_out` still enforces it.
#[tauri::command]
pub(crate) fn sign_out_wipe_refusal() -> Option<&'static str> {
    current_refusal(true, false)
}

/// Paired tools act as this human, whose key a plain sign-out keeps, so it
/// needs their revoke-all at least owed: once the marker is saved, the next
/// launch finishes it. Sign out and erase needs it done.
pub(crate) fn pairings_allow(
    cleared: &Result<(), crate::credential_service::Unrevoked>,
    wipe: bool,
) -> bool {
    match cleared {
        Ok(()) => true,
        Err(unrevoked) => !wipe && unrevoked.recorded,
    }
}

/// Records the choices and restarts; the next launch deletes.
#[tauri::command]
pub(crate) async fn sign_out<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    wipe: bool,
    remove_agents: bool,
) -> Result<(), Failure> {
    if let Some(message) = current_refusal(wipe, remove_agents) {
        return Err(refuse(message));
    }
    let paths = Paths::resolve(&app.config().identifier);
    let (Some(paths), Some(instance)) = (paths, app.try_state::<Instance>()) else {
        return Err(refuse(
            "Couldn't find this app's local storage; nothing was removed",
        ));
    };
    let choices = Choices {
        wipe,
        remove_agents,
    };
    // Agents run as plugin host processes, which stop when Buzz exits.
    let shutdown = || async { Ok(()) };
    let revoke = || async {
        match app.try_state::<crate::credential_service::CredentialService>() {
            Some(credentials) if !pairings_allow(&credentials.clear_pairings().await, wipe) => Err(
                refuse("Couldn't revoke paired command-line tools; nothing was signed out"),
            ),
            _ => Ok(()),
        }
    };
    let identity = app.state::<crate::identity::IdentityHost>().inner().clone();
    let pairing = app.state::<crate::pairing::Pairing>().inner().clone();
    let backup = app
        .state::<crate::nsec_backup::NsecBackupHost>()
        .inner()
        .clone();
    // Close the signer and any pairing that already holds a copy of the key.
    let close = || {
        backup.close();
        app.state::<crate::federated_identity::FederatedIdentity>()
            .close();
        identity.close();
        pairing.close();
    };
    // Captured natively before signing closes, never from the caller.
    let owner = || identity.prepare_sign_out();
    // Credential forms and new credential work stop before sign-out takes the
    // fence; work already running keeps its share, so the fence refuses.
    let _paused = match app.try_state::<crate::host_secrets::HostSecrets>() {
        Some(secrets) => Some(secrets.pause().await),
        None => None,
    };
    attempt(
        &instance,
        &paths,
        choices,
        owner,
        revoke,
        close,
        shutdown,
        || exit_fenced(app.clone()),
    )
    .await?;
    crate::relaunch::request(&app);
    Ok(())
}

#[cfg(test)]
mod tests;
