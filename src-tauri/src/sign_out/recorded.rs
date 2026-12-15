//! The cleanup a sign-out owes, recorded with its intent beside app data, so
//! a later launch finishes it even after Buzz moved its
//! storage, changed what it cleans up or lost the launch that began it.
//!
//! Only this native app writes it, from paths it resolved itself, into a
//! record only this OS account can write; no caller supplies one. It names
//! folders, never what to do with them: each has a fixed role under policy 1,
//! and a launch that can't check every one against its role keeps the record
//! and refuses to start. It never adds a folder a newer Buzz cleans up, so an
//! older sign-out removes only what its own launch would have.
use super::{Paths, AGENT_OWNERSHIP, LOCK};
#[cfg(unix)]
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

const POLICY: u32 = 1;
/// Native units (bytes, or UTF-16 code units on Windows) in one path.
const MAX_PATH: usize = 8192;
/// Local data, cache and macOS WebKit storage, and one to spare.
const MAX_OTHERS: usize = 4;
#[cfg(unix)]
const PLATFORM: &str = "unix";
#[cfg(windows)]
const PLATFORM: &str = "windows";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Cleanup {
    policy: u32,
    /// The native completion count when this launch committed the intent.
    pub(super) finished_before: u64,
    platform: String,
    /// The human key store the sign-out removes the key from.
    service: String,
    /// App data; its folder holds the instance locks, agent ownership locks,
    /// finished record and federated sessions' index.
    app_data: Native,
    /// Other wiped folders, each named for the app identifier.
    others: Vec<Native>,
    /// Saved relay images, cleaned on every sign-out.
    media: Native,
    backups: Native,
    /// The paired-tools approval's account, from the app data path it was saved under.
    pairing: String,
}

/// A path exactly as the OS gave it: raw bytes on Unix, UTF-16 on Windows.
#[derive(Debug, Deserialize, Serialize)]
#[serde(transparent)]
struct Native(#[cfg(unix)] String, #[cfg(windows)] Vec<u16>);
impl Native {
    #[cfg(unix)]
    fn of(path: &Path) -> Self {
        use std::os::unix::ffi::OsStrExt;
        Self(STANDARD.encode(path.as_os_str().as_bytes()))
    }
    #[cfg(windows)]
    fn of(path: &Path) -> Self {
        use std::os::windows::ffi::OsStrExt;
        Self(path.as_os_str().encode_wide().collect())
    }
    #[cfg(unix)]
    fn path(&self) -> Option<PathBuf> {
        use std::os::unix::ffi::OsStringExt;
        let bytes = STANDARD.decode(&self.0).ok()?;
        (bytes.len() <= MAX_PATH && !bytes.contains(&0))
            .then(|| PathBuf::from(OsString::from_vec(bytes)))
    }
    #[cfg(windows)]
    fn path(&self) -> Option<PathBuf> {
        use std::os::windows::ffi::OsStringExt;
        (self.0.len() <= MAX_PATH && !self.0.contains(&0))
            .then(|| PathBuf::from(OsString::from_wide(&self.0)))
    }
}

/// Absolute, with nothing to resolve: no `.`, `..` or repeated separator, so
/// it names exactly the folder its launch used. Windows only on a drive or share.
fn plain(path: &Path) -> bool {
    #[cfg(windows)]
    let rooted = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::UNC(..))
    );
    #[cfg(not(windows))]
    let rooted = true;
    rooted
        && path.is_absolute()
        && path.components().collect::<PathBuf>() == path
        && !path.components().any(|part| part == Component::ParentDir)
}

fn named(path: &Path, name: &str) -> bool {
    path.file_name().is_some_and(|file| file == name)
}

impl Paths {
    /// This launch's cleanup, to record. Refused when policy 1 couldn't run
    /// it from the record alone, so nothing is committed that no launch can finish.
    fn cleanup(&self) -> Result<Cleanup, &'static str> {
        let cleanup = Cleanup {
            policy: POLICY,
            finished_before: super::finished(&self.finished).map_err(|_| "sign-out count")?,
            platform: PLATFORM.into(),
            service: self.service.clone(),
            app_data: Native::of(&self.app_data),
            others: self.others.iter().map(|path| Native::of(path)).collect(),
            media: Native::of(&self.media),
            backups: Native::of(&self.backups),
            pairing: self.pairing.clone(),
        };
        self.recorded(&self.identifier, &cleanup)?;
        Ok(cleanup)
    }

    /// This launch's cleanup as the intent records it.
    pub(super) fn recording(&self) -> Result<buzzodz_plugins::secret_vault::Cleanup, &'static str> {
        buzzodz_plugins::secret_vault::Cleanup::new(&self.cleanup()?)
            .map_err(|_| "sign-out cleanup")
    }

    /// The storage a recorded sign-out cleans up, checked against each role,
    /// with this launch's key stores. Its local steps never move or copy
    /// anything, so it has no moves or seeds.
    pub(super) fn recorded(
        &self,
        identifier: &str,
        cleanup: &Cleanup,
    ) -> Result<Paths, &'static str> {
        if cleanup.policy != POLICY || cleanup.platform != PLATFORM {
            return Err("unsupported sign-out policy");
        }
        if cleanup.service != self.service {
            return Err("another key store's sign-out");
        }
        if Path::new(identifier).components().collect::<Vec<_>>()
            != [Component::Normal(identifier.as_ref())]
        {
            return Err("sign-out identifier");
        }
        let decode = |native: &Native| native.path().filter(|path| plain(path));
        let app_data = decode(&cleanup.app_data)
            .filter(|path| named(path, identifier))
            .ok_or("sign-out app data")?;
        let data = app_data.parent().ok_or("sign-out app data")?.to_owned();
        let others = cleanup
            .others
            .iter()
            .map(|native| decode(native).filter(|path| named(path, identifier)))
            .collect::<Option<Vec<_>>>()
            .filter(|others| others.len() <= MAX_OTHERS)
            .ok_or("sign-out folders")?;
        let media = decode(&cleanup.media)
            .filter(|path| {
                named(path, crate::relay::MEDIA_CACHE_DIR)
                    && path
                        .parent()
                        .is_some_and(|parent| named(parent, identifier))
            })
            .ok_or("sign-out saved images")?;
        let backups = decode(&cleanup.backups)
            .filter(|path| {
                path.ends_with(Path::new(".buzz-foundation/nsec-backups").join(&self.service))
            })
            .ok_or("sign-out backups")?;
        // A SHA-256 digest, shaped like an identity's public key.
        if !buzzodz_plugins::secret_vault::valid_viewer(&cleanup.pairing) {
            return Err("sign-out paired tools");
        }
        // No wiped folder may hold another, or the locks and records beside
        // app data.
        let targets: Vec<&Path> = std::iter::once(app_data.as_path())
            .chain(others.iter().map(PathBuf::as_path))
            .chain([backups.as_path()])
            .collect();
        for (index, target) in targets.iter().enumerate() {
            let protected = targets
                .iter()
                .enumerate()
                .filter(|(other, _)| *other != index)
                .map(|(_, path)| *path)
                .chain([data.as_path()]);
            if protected.into_iter().any(|path| path.starts_with(target)) {
                return Err("sign-out folders overlap");
            }
        }
        Ok(Paths {
            marker: data.join(super::marker_name(identifier, &self.service)),
            finished: data.join(super::finished_name(&self.service)),
            lock: data.join(LOCK),
            key_lock: data.join(super::key_lock_name(&self.service)),
            ownership: data.join(AGENT_OWNERSHIP),
            federated: crate::federated_identity::store::root_in(&data),
            app_data,
            backups,
            others,
            media,
            moves: Vec::new(),
            seeds: Vec::new(),
            identifier: identifier.to_owned(),
            service: self.service.clone(),
            pairing: cleanup.pairing.clone(),
            custodian: self
                .custodian
                .as_ref()
                .map_err(Clone::clone)
                .and_then(|custodian| {
                    buzzodz_plugins::secret_vault::Custodian::new(
                        &data,
                        &self.service,
                        custodian.build(),
                    )
                }),
            home: self.home.clone(),
            vault_keys: self.vault_keys.clone(),
            release: self.release.clone(),
        })
    }
}
