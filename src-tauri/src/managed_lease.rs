//! A managed runtime can launch a tool next to its executable long after it starts.

use std::ffi::OsString;
use std::fs::{self, File, TryLockError};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use buzzodz_plugins::{HostProcess, Manager};

use crate::managed::{catalog_pins, check, hold, newer, program, read_current};

const DEFERRED: &str = ".prune-on-exit";

/// One process's use of an installed version.
pub(crate) struct VersionLease {
    file: Option<File>,
    folder: PathBuf,
    manager: Manager,
}

impl VersionLease {
    pub(crate) fn program(
        root: &Path,
        declared: &HostProcess,
        version: &str,
        manager: Manager,
    ) -> Result<(PathBuf, Self), String> {
        check(root, true)?;
        let _held = hold(&root.join(".lock"))?;
        let managed = declared.managed.as_ref().ok_or("Process is not managed")?;
        let program = program(root, managed, &declared.program, version)?;
        let folder = root.join(version);
        let file = open(&folder).map_err(|_| "Could not mark the version in use")?;
        file.lock_shared()
            .map_err(|_| "Could not mark the version in use")?;
        Ok((
            program,
            Self {
                file: Some(file),
                folder,
                manager,
            },
        ))
    }
}

impl Drop for VersionLease {
    fn drop(&mut self) {
        drop(self.file.take());
        if !self.folder.join(DEFERRED).is_file() {
            return;
        }
        let (folder, manager) = (self.folder.clone(), self.manager.clone());
        // The last process can belong to a different Buzz build from the one
        // that scheduled the prune. Leaving the request beside the program lets
        // either build finish it and ties it to that installation.
        tauri::async_runtime::spawn_blocking(move || finish(&folder, &manager));
    }
}

fn finish(folder: &Path, manager: &Manager) -> Result<(), String> {
    let root = folder
        .parent()
        .expect("version folder is under the managed root");
    let version = folder
        .file_name()
        .and_then(|name| name.to_str())
        .expect("valid version name");
    check(root, true)?;
    let _held = hold(&root.join(".lock"))?;
    if check(folder, true).is_err() || !folder.join(DEFERRED).is_file() {
        return Ok(());
    }
    let Some(current) = read_current(root) else {
        return Ok(());
    };
    if version == current || newer(version, &current) {
        return Ok(());
    }
    if catalog_pins(manager, root)?
        .iter()
        .any(|pin| pin == version)
    {
        return cancel_prune(folder);
    }
    remove_unused(folder)
        .map(|_| ())
        .map_err(|_| "Could not remove the version".into())
}

/// Cancels a prior cleanup when a later switch needs this copy. Call under `.lock`.
pub(crate) fn cancel_prune(folder: &Path) -> Result<(), String> {
    match fs::remove_file(folder.join(DEFERRED)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Could not keep the managed copy".into()),
    }
}

/// Tries the prune again after arming cleanup. A process that exits before
/// it sees the marker has already released its lock. Call under `.lock`.
pub(crate) fn prune(folder: &Path) -> io::Result<bool> {
    if remove_unused(folder)? {
        return Ok(true);
    }
    match File::options()
        .write(true)
        .create_new(true)
        .open(folder.join(DEFERRED))
    {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    remove_unused(folder)
}

fn lock_path(folder: &Path) -> PathBuf {
    let mut name = OsString::from(".in-use-");
    name.push(folder.file_name().expect("version folder has a name"));
    folder.with_file_name(name)
}

fn open(folder: &Path) -> io::Result<File> {
    File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path(folder))
}

/// The root lock keeps launches from opening this version's lock file until
/// removal is complete, so a reinstall cannot leave two locks for one version.
fn remove_unused(folder: &Path) -> io::Result<bool> {
    let file = open(folder)?;
    match file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(false),
        Err(TryLockError::Error(error)) => return Err(error),
    }
    match fs::remove_dir_all(folder) {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    drop(file);
    let _ = fs::remove_file(lock_path(folder));
    Ok(true)
}
