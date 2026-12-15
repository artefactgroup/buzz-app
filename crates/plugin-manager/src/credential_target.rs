//! What a native credential form needs from the plugin manager: the plugin
//! home and profile credentials are saved under, the plugin and slot a form is for, and
//! a way to tell the form when management takes that authority away.
use crate::{
    bundled_enabled, bundled_manifests_for, err, hash, read_file_limited, secret_slots,
    secret_vault, valid_id, Manager, Registry, Result,
};
use cap_fs_ext::MetadataExt as _;
use std::fs::{File, OpenOptions};
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Plugins a management action is about to change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Retire<'a> {
    Plugin(&'a str),
    All,
}
pub(crate) type Retirement = Arc<dyn Fn(Retire<'_>) + Send + Sync>;
pub(crate) type Forgotten = Arc<dyn Fn() + Send + Sync>;
/// Runs [`Manager::on_forget`]'s hook when dropped. An action binds it before
/// its locks, so it drops after them.
pub(crate) struct Forgetting(pub(crate) Option<Forgotten>);
impl Drop for Forgetting {
    fn drop(&mut self) {
        if let Some(forgot) = &self.0 {
            forgot();
        }
    }
}

const CHANGED: &str = "Plugins changed; open the form again";
const BUSY: &str = "Plugins are changing; try again in a moment";
/// How long a credential form waits for a registry read already under way.
const REGISTRY_WAIT: Duration = Duration::from_millis(250);

/// Why a credential target can't be found, or no longer stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stale {
    /// The registry lock stayed taken past a short wait. Nothing is known to
    /// have changed, so the same check may simply run again.
    Busy,
    /// The target changed, is gone or couldn't be checked.
    Refused(String),
}
impl From<String> for Stale {
    fn from(error: String) -> Self {
        Self::Refused(error)
    }
}
impl From<&str> for Stale {
    fn from(error: &str) -> Self {
        Self::Refused(error.into())
    }
}
impl From<Stale> for String {
    fn from(stale: Stale) -> Self {
        match stale {
            Stale::Busy => BUSY.into(),
            Stale::Refused(error) => error,
        }
    }
}

/// `registry.json` as one look found it, kept open so its file can't be
/// reused by a later one. Any replacement, even with the same bytes, differs.
pub struct Incarnation(Option<Seen>);
struct Seen {
    _file: File,
    dev: u64,
    ino: u64,
    digest: String,
}
impl Incarnation {
    fn of(path: &Path) -> Result<Self> {
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Self(None)),
            Err(error) => return Err(err(error)),
        };
        let meta = cap_std::fs::File::from_std(file.try_clone().map_err(err)?)
            .metadata()
            .map_err(err)?;
        let text = read_file_limited(file.try_clone().map_err(err)?)?;
        Ok(Self(Some(Seen {
            _file: file,
            dev: meta.dev(),
            ino: meta.ino(),
            digest: hash(text.as_bytes()),
        })))
    }
    fn same(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (None, None) => true,
            (Some(a), Some(b)) => a.dev == b.dev && a.ino == b.ino && a.digest == b.digest,
            _ => false,
        }
    }
}

/// The registry lock, held: no management in any copy of Buzz using this
/// profile commits until it drops.
pub struct RegistryHold(#[allow(dead_code)] File);

/// An enabled plugin's declared credential slot, as its current release says.
pub struct CredentialTarget {
    pub id: String,
    pub revision: String,
    /// The plugin's display name.
    pub name: String,
    pub slot: secret_slots::SecretSlot,
    registry: Incarnation,
}

impl Manager {
    /// Tell `retire` before each management action that may take a plugin's
    /// authority, before it takes any lock. It must not block.
    pub fn on_retire(&mut self, retire: impl Fn(Retire<'_>) + Send + Sync + 'static) {
        self.retire = Some(Arc::new(retire));
    }
    /// Tell `forgot` after each of those actions, once it holds no lock, so
    /// the app can drop what the action forgot from the key store. It must
    /// not block.
    pub fn on_forget(&mut self, forgot: impl Fn() + Send + Sync + 'static) {
        self.forgot = Some(Arc::new(forgot));
    }
    #[must_use]
    pub(crate) fn retire(&self, what: Retire<'_>) -> Forgetting {
        if let Some(retire) = &self.retire {
            retire(what);
        }
        Forgetting(self.forgot.clone())
    }

    /// The plugin home's ID and this profile's credentials there.
    pub fn credential_context(&self) -> secret_vault::Result<(String, secret_vault::Profile)> {
        let home = secret_vault::home_id(&self.home)?;
        let profile = secret_vault::Profile::new(&self.home, &self.profile, &self.root)?;
        Ok((home, profile))
    }

    /// `slot` of plugin `id` at `revision`, if it is enabled and current. The
    /// release's trust is checked with `viewer` as the self-developed
    /// publisher, never by reading the saved identity, and the registry lock
    /// is only tried, never waited on, so this can run under credential locks.
    pub fn credential_target(
        &self,
        id: &str,
        revision: &str,
        slot: &str,
        viewer: &str,
    ) -> Result<CredentialTarget> {
        self.target(id, revision, slot, viewer)
            .map_err(String::from)
    }
    fn target(
        &self,
        id: &str,
        revision: &str,
        slot: &str,
        viewer: &str,
    ) -> std::result::Result<CredentialTarget, Stale> {
        valid_id(id)?;
        valid_id(slot)?;
        let (registry, seen) = self.registry_seen()?;
        let manifest = if revision == "bundled" {
            let enabled = bundled_enabled(&registry, id);
            bundled_manifests_for(self.gateway)
                .into_iter()
                .find(|manifest| manifest.id == id && enabled)
                .ok_or("Bundled plugin is disabled or unavailable")?
        } else {
            if self.external_plugins_paused() {
                return Err("External plugins are disabled in safe mode".into());
            }
            let plugin = registry
                .installed
                .get(id)
                .ok_or("Plugin is not installed")?;
            if !plugin.enabled || plugin.current != revision {
                return Err("Plugin was disabled or updated; refresh the catalog".into());
            }
            self.artifact_trusting(id, revision, plugin.current_signature.as_ref(), || {
                Ok(viewer.to_owned())
            })?
            .manifest
        };
        let slot = manifest
            .host
            .iter()
            .flat_map(|host| &host.secrets)
            .find(|declared| declared.id == slot)
            .cloned()
            .ok_or("This plugin doesn't declare that credential")?;
        if !self.registry_seen()?.1.same(&seen) {
            return Err(CHANGED.into());
        }
        Ok(CredentialTarget {
            id: id.into(),
            revision: revision.into(),
            name: manifest.name,
            slot,
            registry: seen,
        })
    }

    /// A fresh target for one new save of what `shown` shows, refused unless
    /// the plugin, release, name and slot policy are all the same. Changes
    /// since `shown` was read, even turning the plugin off and on again, don't
    /// refuse it; [`Self::credential_current`] then holds this attempt to it.
    pub fn credential_attempt(
        &self,
        shown: &CredentialTarget,
        viewer: &str,
    ) -> std::result::Result<CredentialTarget, Stale> {
        let now = self.target(&shown.id, &shown.revision, &shown.slot.id, viewer)?;
        if now.name != shown.name || now.slot != shown.slot {
            return Err(CHANGED.into());
        }
        Ok(now)
    }

    /// Whether `target` still stands: the registry is the very file it was
    /// read from, unchanged, and the slot's policy is the same.
    pub fn credential_current(
        &self,
        target: &CredentialTarget,
        viewer: &str,
    ) -> std::result::Result<(), Stale> {
        let now = self.target(&target.id, &target.revision, &target.slot.id, viewer)?;
        if now.slot != target.slot || !now.registry.same(&target.registry) {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    /// [`Self::credential_current`], then the registry lock while the
    /// registry is still the file `target` was read from, so `target` stands
    /// until the hold drops.
    pub fn credential_held(
        &self,
        target: &CredentialTarget,
        viewer: &str,
    ) -> std::result::Result<RegistryHold, Stale> {
        self.credential_current(target, viewer)?;
        let lock = self.try_lock()?;
        if !Incarnation::of(&self.root.join("registry.json"))?.same(&target.registry) {
            return Err(CHANGED.into());
        }
        Ok(RegistryHold(lock))
    }

    fn registry_seen(&self) -> std::result::Result<(Registry, Incarnation), Stale> {
        let _lock = self.try_lock()?;
        let registry = self.read()?;
        // After the read, which may have rewritten the file.
        let seen = Incarnation::of(&self.root.join("registry.json"))?;
        Ok((registry, seen))
    }

    /// The registry lock, waiting only briefly for a read already under way.
    #[allow(clippy::incompatible_msrv)] // `File` locking, as in `secret_vault`.
    fn try_lock(&self) -> std::result::Result<File, Stale> {
        std::fs::create_dir_all(&self.root).map_err(err)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.root.join("registry.lock"))
            .map_err(err)?;
        let deadline = Instant::now() + REGISTRY_WAIT;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::fs::TryLockError::WouldBlock) => return Err(Stale::Busy),
                Err(std::fs::TryLockError::Error(error)) => return Err(err(error).into()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Incarnation;
    use crate::Manager;
    use std::fs;

    // No platform gate: a held look keeps `registry.json` open, and replacing
    // it, as every registry save does, must still succeed on Windows too.
    #[test]
    fn a_held_registry_look_never_blocks_replacement_and_never_matches_it() {
        let temp = tempfile::tempdir().unwrap();
        let manager = Manager::open(Some(temp.path().into()), "test", false).unwrap();
        let path = manager.root.join("registry.json");
        let registry = manager.read().unwrap();
        manager.save(&registry).unwrap();
        let bytes = fs::read(&path).unwrap();
        let (_, held) = manager.registry_seen().unwrap();
        assert!(held.same(&Incarnation::of(&path).unwrap()));
        for _ in 0..2 {
            manager.save(&registry).unwrap();
            assert_eq!(fs::read(&path).unwrap(), bytes);
            let now = Incarnation::of(&path).unwrap();
            assert!(!held.same(&now));
            assert!(now.same(&Incarnation::of(&path).unwrap()));
        }
    }
}
