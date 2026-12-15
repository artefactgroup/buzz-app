//! Copies of programs the host installs per version, under Buzz's data folder
//! for this OS and shared by every Buzz build on the computer. A manifest
//! declares one as `"managed": { "dir": …, "entry": … }`; the caller names the
//! version to run.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use buzzodz_plugins::{HostProcess, ManagedCopy};
use futures_util::StreamExt as _;
use sha2::{Digest as _, Sha256};
use tokio::io::AsyncWriteExt as _;

use crate::{with_manager, PluginManager};

/// The most a download may send, as it streams: well above any release.
const MAX_DOWNLOAD_BYTES: u64 = 1 << 30;
/// A download that sends nothing for this long is given up.
const STALL: Duration = Duration::from_secs(60);

/// Returned when the version has no program, so a caller can read `current`
/// again and retry: another build may have pruned the version it read.
pub(crate) const NOT_INSTALLED: &str = "not-installed";

/// Where `dir` lives. These are the folders the plugins' install scripts used,
/// so existing installs stay where they are.
pub(crate) fn root(dir: &str) -> Result<PathBuf, String> {
    let data = if cfg!(target_os = "macos") {
        dirs::home_dir().map(|home| home.join("Library/Application Support/Buzz"))
    } else if cfg!(windows) {
        dirs::data_local_dir().map(|local| local.join("Buzz"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|value| Path::new(value).is_absolute())
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|home| home.join(".local/share")))
            .map(|data| data.join("buzz"))
    };
    Ok(data.ok_or("No data folder")?.join(dir))
}

/// Dot-separated groups of ASCII digits, so a version always names one folder.
pub(crate) fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

/// The program of `version` inside `root`. Every folder from the root down,
/// and the program itself, must be a real one rather than a link, so the path
/// can't lead outside the root; nothing is looked up on PATH.
pub(crate) fn program(
    root: &Path,
    managed: &ManagedCopy,
    program: &str,
    version: &str,
) -> Result<PathBuf, String> {
    if !valid_version(version) {
        return Err("Invalid version".into());
    }
    let entry = managed.entry.as_deref().unwrap_or(program);
    let mut path = root.to_path_buf();
    let mut parts: Vec<String> = std::iter::once(version)
        .chain(entry.split('/'))
        .map(str::to_owned)
        .collect();
    if cfg!(windows) {
        let last = parts.last_mut().expect("an entry has a name");
        if Path::new(last.as_str()).extension().is_none() {
            last.push_str(".exe");
        }
    }
    check(&path, true)?;
    let count = parts.len();
    for (index, part) in parts.into_iter().enumerate() {
        path.push(part);
        check(&path, index + 1 < count)?;
    }
    Ok(path)
}

/// A real folder, or for the last part a real file; a link is refused.
pub(crate) fn check(path: &Path, folder: bool) -> Result<(), String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(NOT_INSTALLED.into())
        }
        Err(_) => return Err("Could not read the managed copy".into()),
    };
    if is_link(&metadata) {
        return Err("The managed copy is a link".into());
    }
    let kind = if folder {
        metadata.is_dir()
    } else {
        metadata.is_file()
    };
    if kind {
        Ok(())
    } else {
        Err("The managed copy is not a regular file".into())
    }
}

/// Symlinks everywhere, and on Windows also junctions and other reparse points.
pub(crate) fn is_link(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

/// Where a version's program goes, before anything is there to check.
fn target(root: &Path, managed: &ManagedCopy, program: &str, version: &str) -> PathBuf {
    let mut path = root.join(version);
    path.extend(managed.entry.as_deref().unwrap_or(program).split('/'));
    if cfg!(windows) && path.extension().is_none() {
        path.set_extension("exe");
    }
    path
}

/// The plugin's managed process `process_id`, with its folder, origins and pins.
async fn declared(
    manager: &tauri::State<'_, PluginManager>,
    id: &str,
    revision: &str,
    process_id: &str,
) -> Result<Declared, String> {
    let (id, revision, process_id) = (id.to_owned(), revision.to_owned(), process_id.to_owned());
    let (process, grants) = with_manager(manager.clone(), move |manager| {
        let process = crate::host_process::declared_process(&manager, &id, &revision, &process_id)?;
        let grants = manager.host_grants(&id, &revision)?;
        Ok((process, grants))
    })
    .await?;
    let managed = process.managed.clone().ok_or("Process is not managed")?;
    let root = root(&managed.dir)?;
    Ok(Declared {
        process,
        managed,
        root,
        origins: grants.network_origins,
    })
}

struct Declared {
    process: HostProcess,
    managed: ManagedCopy,
    root: PathBuf,
    origins: Vec<String>,
}

pub(crate) fn catalog_pins(
    manager: &buzzodz_plugins::Manager,
    root: &Path,
) -> Result<Vec<String>, String> {
    // A disabled plugin can later launch a copy from the same root.
    let catalog = manager.catalog()?;
    Ok(pinned(
        root,
        catalog
            .plugins
            .iter()
            .filter_map(|plugin| plugin.manifest.host.as_ref())
            .flat_map(|host| &host.processes),
    ))
}

/// Versions under `root` that a declared pinned file is in, so pruning keeps
/// them even when a plugin forgets to. Paths are expanded like a spawn's and
/// compared without touching the disk, so a pin whose file is gone still counts.
fn pinned<'a>(root: &Path, processes: impl Iterator<Item = &'a HostProcess>) -> Vec<String> {
    let root = normalize(root);
    processes
        .filter_map(|process| process.artifact.as_ref())
        .filter_map(|artifact| crate::host_process::expand_home(&artifact.path).ok())
        .filter_map(|path| {
            let path = normalize(&path);
            let rest = strip(&path, &root)?;
            let version = rest.components().next()?.as_os_str().to_str()?.to_owned();
            valid_version(&version).then_some(version)
        })
        .collect()
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// `path` under `root`, compared folder by folder; ignoring case where the
/// file system usually does.
fn strip<'a>(path: &'a Path, root: &Path) -> Option<&'a Path> {
    let same = |a: Component, b: Component| {
        if cfg!(any(target_os = "macos", windows)) {
            a.as_os_str().to_string_lossy().to_lowercase()
                == b.as_os_str().to_string_lossy().to_lowercase()
        } else {
            a == b
        }
    };
    let mut rest = path.components();
    for part in root.components() {
        same(rest.next()?, part).then_some(())?;
    }
    Some(rest.as_path())
}

fn valid_checksum(sha256: &str) -> bool {
    sha256.len() == 64
        && sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256_of(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha256::new();
    let mut chunk = [0; 8192];
    loop {
        match file.read(&mut chunk).ok()? {
            0 => break,
            read => hash.update(&chunk[..read]),
        }
    }
    Some(hex::encode(hash.finalize()))
}

#[cfg(unix)]
fn executable(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}
#[cfg(not(unix))]
fn executable(_: &Path) -> std::io::Result<()> {
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Install {
    version: String,
    url: String,
    sha256: String,
    #[serde(default)]
    archive: Option<String>,
}

/// Downloads a release of a managed process into its version folder, checking
/// its sha256 as it streams, unless that version is already there with the
/// same bytes. Partial downloads have their own names, so builds installing at
/// once never write over each other, and a finished one moves into place
/// whole.
#[tauri::command]
pub(crate) async fn plugin_host_managed_install(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
    install: Install,
) -> Result<&'static str, String> {
    let Declared {
        process,
        managed,
        root,
        origins,
        ..
    } = declared(&manager, &id, &revision, &process_id).await?;
    if !valid_version(&install.version) || !valid_checksum(&install.sha256) {
        return Err("Invalid release".into());
    }
    let packaged = match install.archive.as_deref() {
        None => false,
        Some("tar.gz") => true,
        Some(_) => return Err("Unsupported archive".into()),
    };
    let url = reqwest::Url::parse(&install.url).map_err(|_| "Invalid release URL")?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Invalid release URL".into());
    }
    if url.scheme() != "https" || !origins.contains(&url.origin().ascii_serialization()) {
        return Err("Host request origin is not declared".into());
    }
    let client = crate::host_request::client(false)?;
    if packaged {
        return install_package(
            client,
            url,
            &root,
            &managed,
            &process.program,
            &install.version,
            &install.sha256,
        )
        .await;
    }
    install_release(
        root,
        managed,
        process.program,
        install.version,
        install.sha256,
        url,
        client,
    )
    .await
}

/// Installs a checked release from `url` with `client`, or reuses the same
/// bytes already there.
async fn install_release(
    root: PathBuf,
    managed: ManagedCopy,
    program: String,
    version: String,
    sha256: String,
    url: reqwest::Url,
    client: &reqwest::Client,
) -> Result<&'static str, String> {
    let binary = target(&root, &managed, &program, &version);
    let reuse = binary.clone();
    let expected = sha256.clone();
    let (root_for_check, managed_for_check) = (root.clone(), managed.clone());
    let (program_for_check, version_for_check) = (program.clone(), version.clone());
    let reused = tauri::async_runtime::spawn_blocking(move || {
        program_matches(
            &root_for_check,
            &managed_for_check,
            &program_for_check,
            &version_for_check,
            &reuse,
            &expected,
        )
    })
    .await
    .map_err(|_| "Install failed")?;
    if reused {
        return Ok("already-installed");
    }
    let folder = binary.parent().ok_or("Invalid release")?.to_path_buf();
    let folders = || -> Result<Vec<PathBuf>, String> {
        let mut walk = root.clone();
        let mut all = vec![walk.clone()];
        for part in folder
            .strip_prefix(&root)
            .map_err(|_| "Invalid release")?
            .components()
        {
            walk.push(part);
            all.push(walk.clone());
        }
        Ok(all)
    };
    // No folder on the way may be a link, before or after making the rest.
    for existing in folders()? {
        match check(&existing, true) {
            Err(error) if error == NOT_INSTALLED => break,
            other => other?,
        }
    }
    std::fs::create_dir_all(&folder).map_err(|_| "Could not make the install folder")?;
    for made in folders()? {
        check(&made, true)?;
    }
    let part = Part(folder.join(format!(".part-{}", uuid::Uuid::new_v4().simple())));
    if download(client, url, &part.0).await? != sha256 {
        return Err("The download did not match its checksum".into());
    }
    if executable(&part.0)
        .and_then(|()| std::fs::rename(&part.0, &binary))
        .is_ok()
    {
        return Ok("installed");
    }
    // Another build may have put the same release in place first, and on
    // Windows its running program can't be replaced.
    let reused = tauri::async_runtime::spawn_blocking(move || {
        program_matches(&root, &managed, &program, &version, &binary, &sha256)
    })
    .await
    .map_err(|_| "Install failed")?;
    if reused {
        Ok("already-installed")
    } else {
        Err("Could not install the download".into())
    }
}

/// A partial download, deleted unless it was moved into place, including
/// when the install is cancelled.
struct Part(PathBuf);

impl Drop for Part {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Installs a `.tar.gz` release: the checked download unpacks into a fresh
/// folder beside the versions, which moves into place whole once it holds the
/// program. The archive's checksum covers its compressed bytes, so a version
/// already holding its program is reused as is.
async fn install_package(
    client: &reqwest::Client,
    url: reqwest::Url,
    root: &Path,
    managed: &ManagedCopy,
    program_name: &str,
    version: &str,
    sha256: &str,
) -> Result<&'static str, String> {
    if program(root, managed, program_name, version).is_ok() {
        return Ok("already-installed");
    }
    // Checked before anything is made through a link there, and again after.
    if root.symlink_metadata().is_ok() {
        check(root, true)?;
    }
    std::fs::create_dir_all(root).map_err(|_| "Could not make the install folder")?;
    check(root, true)?;
    let tag = uuid::Uuid::new_v4().simple().to_string();
    let part = Part(root.join(format!(".part-{tag}")));
    if download(client, url, &part.0).await? != sha256 {
        return Err("The download did not match its checksum".into());
    }
    let (root, managed) = (root.to_path_buf(), managed.clone());
    let (program_name, version) = (program_name.to_owned(), version.to_owned());
    // The guards move in, so a cancelled install still cleans up after the
    // unpack it can't stop. Every unpack runs under `.lock`, so a leftover
    // staging folder belongs to no running install.
    tauri::async_runtime::spawn_blocking(move || {
        let _held = hold(&root.join(".lock"))?;
        check(&root, true)?;
        let installed = || program(&root, &managed, &program_name, &version).is_ok();
        if installed() {
            return Ok("already-installed");
        }
        sweep_staging(&root, &part.0);
        let staging = Staging(root.join(format!(".tmp-{version}-{tag}")));
        let entry = target(Path::new(""), &managed, &program_name, "");
        crate::managed_unpack::place(&part.0, &staging.0, &root.join(&version), &entry, installed)
    })
    .await
    .map_err(|_| "Install failed".to_owned())?
}

/// A folder a package unpacks into, deleted unless it was moved into place.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Removes the `.tmp-*` folders and `.part-*` downloads an install that
/// crashed left in `root`, except the caller's own download `keep`. Downloads
/// run outside `.lock`, so only a part untouched for an hour is taken as left.
fn sweep_staging(root: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let name = entry.file_name();
        let name = name.to_str().unwrap_or_default();
        if name.starts_with(".tmp-") && metadata.is_dir() && !is_link(&metadata) {
            let _ = std::fs::remove_dir_all(entry.path());
        } else if name.starts_with(".part-")
            && metadata.is_file()
            && !is_link(&metadata)
            && entry.path() != keep
            && left(&metadata)
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Whether nothing has written a file for an hour, far longer than any
/// download stalls or waits on `.lock`.
fn left(metadata: &std::fs::Metadata) -> bool {
    metadata
        .modified()
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|idle| idle > LEFT)
}

const LEFT: Duration = Duration::from_secs(60 * 60);

/// Whether the version's program is already installed with these bytes; if
/// so, it is made executable again.
fn program_matches(
    root: &Path,
    managed: &ManagedCopy,
    program_name: &str,
    version: &str,
    binary: &Path,
    sha256: &str,
) -> bool {
    program(root, managed, program_name, version).is_ok()
        && sha256_of(binary).as_deref() == Some(sha256)
        && executable(binary).is_ok()
}

/// Streams `url` into `part`, returning its sha256.
async fn download(
    client: &reqwest::Client,
    url: reqwest::Url,
    part: &Path,
) -> Result<String, String> {
    let response = tokio::time::timeout(STALL, client.get(url).send())
        .await
        .map_err(|_| "The download stalled")?
        .map_err(|_| "The download failed")?;
    if !response.status().is_success() {
        return Err(format!(
            "The download failed: HTTP {}",
            response.status().as_u16()
        ));
    }
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(part)
        .await
        .map_err(|_| "Could not save the download")?;
    let mut hash = Sha256::new();
    let mut total = 0u64;
    let mut stream = response.bytes_stream();
    loop {
        let chunk = match tokio::time::timeout(STALL, stream.next()).await {
            Err(_) => return Err("The download stalled".into()),
            Ok(None) => break,
            Ok(Some(chunk)) => chunk.map_err(|_| "The download failed")?,
        };
        total += chunk.len() as u64;
        if total > MAX_DOWNLOAD_BYTES {
            return Err("The download is too large".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|_| "Could not save the download")?;
    }
    file.sync_all()
        .await
        .map_err(|_| "Could not save the download")?;
    Ok(hex::encode(hash.finalize()))
}

/// The version `current` names, if it names a valid one.
#[tauri::command]
pub(crate) async fn plugin_host_managed_current(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
) -> Result<Option<String>, String> {
    let Declared { root, .. } = declared(&manager, &id, &revision, &process_id).await?;
    Ok(read_current(&root))
}

pub(crate) fn read_current(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("current")).ok()?;
    let version = text.trim();
    valid_version(version).then(|| version.to_owned())
}

/// Whether release `a` is newer than release `b`.
pub(crate) fn newer(a: &str, b: &str) -> bool {
    // By digits rather than as numbers, which a long part would overflow.
    let parts = |version: &str| -> Vec<(usize, String)> {
        version
            .split('.')
            .map(|part| {
                let digits = part.trim_start_matches('0');
                (digits.len(), digits.to_owned())
            })
            .collect()
    };
    parts(a) > parts(b)
}

/// The lock file a caller names: `.lock` inside the folder, or a file beside
/// it whose name starts with the folder's, as the install scripts used.
fn lock_path(root: &Path, dir: &str, name: &str) -> Result<PathBuf, String> {
    if name == ".lock" {
        return Ok(root.join(name));
    }
    let valid = name
        .strip_prefix(dir)
        .and_then(|rest| rest.strip_prefix('-'))
        .and_then(|rest| rest.strip_suffix(".lock"))
        .is_some_and(|middle| {
            !middle.is_empty()
                && middle
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        });
    if !valid {
        return Err("Invalid lock".into());
    }
    Ok(root.parent().ok_or("Invalid lock")?.join(name))
}

/// Holds an exclusive lock on `path`, shared by every Buzz build: `flock` on
/// macOS and Linux, as the install scripts' `flock(1)` and Perl used, and
/// `LockFileEx` on Windows. The OS drops it if Buzz ends.
pub(crate) fn hold(path: &Path) -> Result<std::fs::File, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "Could not make the lock")?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|_| "Could not open the lock")?;
    file.lock().map_err(|_| "Could not take the lock")?;
    Ok(file)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Use {
    #[serde(default)]
    keep: Vec<String>,
    lock: String,
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub(crate) struct Switched {
    previous: Option<String>,
    pruned: Vec<String>,
    skipped: Vec<String>,
}

/// Makes an installed version the one `current` names, under the caller's
/// lock, then removes versions nobody needs: the new one, the one before it,
/// any newer one another build may be testing, `keep` and pinned versions
/// stay. A version a process still runs from is skipped; its last process
/// removes it when it ends. One Windows refuses to remove is tried again next
/// time.
#[tauri::command]
pub(crate) async fn plugin_host_managed_use(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    process_id: String,
    version: String,
    options: Use,
) -> Result<Switched, String> {
    let catalog = manager.0.clone()?;
    let Declared {
        process,
        managed,
        root,
        ..
    } = declared(&manager, &id, &revision, &process_id).await?;
    let lock = lock_path(&root, &managed.dir, &options.lock)?;
    let mut keep = options.keep;
    tauri::async_runtime::spawn_blocking(move || {
        let root_lock = root.join(".lock");
        // Honor the caller's lock as well as the lock shared with launches and cleanup.
        let _caller = (lock != root_lock).then(|| hold(&lock)).transpose()?;
        let _held = hold(&root_lock)?;
        keep.extend(catalog_pins(&catalog, &root)?);
        switch(&root, &managed, &process.program, &version, &keep)
    })
    .await
    .map_err(|_| "Switch failed")?
}

pub(crate) fn switch(
    root: &Path,
    managed: &ManagedCopy,
    program_name: &str,
    version: &str,
    keep: &[String],
) -> Result<Switched, String> {
    // Checked under the lock: another build may have pruned it meanwhile.
    program(root, managed, program_name, version)?;
    let previous = read_current(root);
    let mut outdated = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|_| "Could not read the install folder")? {
        let Ok(entry) = entry else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let real_folder = std::fs::symlink_metadata(entry.path())
            .is_ok_and(|metadata| metadata.is_dir() && !is_link(&metadata));
        if !real_folder || !valid_version(&name) {
            continue;
        }
        if name == version
            || previous.as_deref() == Some(name.as_str())
            || newer(&name, version)
            || keep.contains(&name)
        {
            crate::managed_lease::cancel_prune(&entry.path())?;
            continue;
        }
        outdated.push((name, entry.path()));
    }
    let next = root.join(format!("current.{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&next, version)
        .and_then(|()| std::fs::rename(&next, root.join("current")))
        .map_err(|_| {
            let _ = std::fs::remove_file(&next);
            "Could not switch versions"
        })?;
    let (mut pruned, mut skipped) = (Vec::new(), Vec::new());
    for (name, folder) in outdated {
        match crate::managed_lease::prune(&folder) {
            Ok(true) => pruned.push(name),
            Ok(false) | Err(_) => skipped.push(name),
        }
    }
    pruned.sort();
    skipped.sort();
    Ok(Switched {
        previous,
        pruned,
        skipped,
    })
}

/// Locks a plugin holds across calls, such as while a sign-in runs. They
/// belong to the page that took them, and go when it reloads.
#[derive(Default)]
struct Held {
    /// Counts page loads, so a lock that arrives after one is dropped.
    page: u64,
    next: u64,
    /// Each held lock by handle, with its plugin.
    locks: HashMap<u64, (String, std::fs::File)>,
}

#[derive(Clone, Default)]
pub(crate) struct ManagedLocks {
    inner: Arc<Mutex<Held>>,
}
impl ManagedLocks {
    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn page(&self) -> u64 {
        self.held().page
    }
    pub(crate) fn page_load(&self) {
        let mut held = self.held();
        held.page += 1;
        held.locks.clear();
    }
    /// Keeps `file` for plugin `id` under a new handle, unless the page that
    /// asked during `page` has since reloaded; then the lock is released.
    fn keep(&self, page: u64, id: String, file: std::fs::File) -> Option<u64> {
        let mut held = self.held();
        if held.page != page {
            return None;
        }
        held.next += 1;
        let handle = held.next;
        held.locks.insert(handle, (id, file));
        Some(handle)
    }
}

#[tauri::command]
pub(crate) async fn plugin_host_managed_lock(
    manager: tauri::State<'_, PluginManager>,
    locks: tauri::State<'_, ManagedLocks>,
    id: String,
    revision: String,
    process_id: String,
    lock: String,
) -> Result<u64, String> {
    let page = locks.page();
    let Declared { managed, root, .. } = declared(&manager, &id, &revision, &process_id).await?;
    let path = lock_path(&root, &managed.dir, &lock)?;
    let file = tauri::async_runtime::spawn_blocking(move || hold(&path))
        .await
        .map_err(|_| "Could not take the lock")??;
    locks
        .keep(page, id, file)
        .ok_or_else(|| "The page reloaded".into())
}

#[tauri::command]
pub(crate) fn plugin_host_managed_unlock(
    locks: tauri::State<'_, ManagedLocks>,
    id: String,
    handle: u64,
) -> Result<(), String> {
    let mut held = locks.held();
    match held.locks.get(&handle) {
        Some((owner, _)) if *owner == id => {
            held.locks.remove(&handle);
            Ok(())
        }
        _ => Err("No such lock".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn managed(entry: Option<&str>) -> ManagedCopy {
        ManagedCopy {
            dir: "agent".into(),
            entry: entry.map(str::to_owned),
            env_presence: Vec::new(),
            env_folders: Vec::new(),
        }
    }

    fn file(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn name(base: &str) -> String {
        if cfg!(windows) {
            format!("{base}.exe")
        } else {
            base.into()
        }
    }

    #[test]
    fn versions_are_dotted_digits() {
        for version in ["1", "2.1.305", "0.172.0"] {
            assert!(valid_version(version), "{version}");
        }
        for version in [
            "",
            ".",
            "..",
            "1..2",
            ".1",
            "1.",
            "1.a",
            "1/2",
            &"1".repeat(65),
        ] {
            assert!(!valid_version(version), "{version}");
        }
    }

    #[test]
    fn runs_the_named_version() {
        let root = tempfile::tempdir().unwrap();
        let expected = root.path().join("1.2.3").join("bin").join(name("agent"));
        file(&expected);
        assert_eq!(
            program(root.path(), &managed(Some("bin/agent")), "agent", "1.2.3"),
            Ok(expected)
        );
        assert_eq!(
            program(root.path(), &managed(None), "agent", "1.2.4"),
            Err(NOT_INSTALLED.into())
        );
        assert_eq!(
            program(root.path(), &managed(None), "agent", ".."),
            Err("Invalid version".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_at_every_level() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        file(&outside.path().join("bin/agent"));
        let root = tempfile::tempdir().unwrap();
        // A version folder that is a link.
        symlink(outside.path(), root.path().join("1")).unwrap();
        // A folder inside a version that is a link.
        std::fs::create_dir(root.path().join("2")).unwrap();
        symlink(outside.path().join("bin"), root.path().join("2/bin")).unwrap();
        // The program itself.
        std::fs::create_dir_all(root.path().join("3/bin")).unwrap();
        symlink(
            outside.path().join("bin/agent"),
            root.path().join("3/bin/agent"),
        )
        .unwrap();
        for version in ["1", "2", "3"] {
            assert_eq!(
                program(root.path(), &managed(Some("bin/agent")), "agent", version),
                Err("The managed copy is a link".into()),
                "{version}"
            );
        }
        // The root itself.
        let parent = tempfile::tempdir().unwrap();
        symlink(root.path(), parent.path().join("agent")).unwrap();
        file(&root.path().join("4/bin/agent"));
        assert_eq!(
            program(
                &parent.path().join("agent"),
                &managed(Some("bin/agent")),
                "agent",
                "4"
            ),
            Err("The managed copy is a link".into())
        );
    }

    /// Serves `body` over plain HTTP to every request, until the test ends.
    fn serve(body: Vec<u8>) -> reqwest::Url {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = [0u8; 4096];
                let _ = stream.read(&mut request);
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        reqwest::Url::parse(&format!("http://{address}/release")).unwrap()
    }

    #[tokio::test]
    async fn installs_switches_and_launches_a_release() {
        // A small program this OS runs, as a release would ship it. A copied
        // macOS system binary is killed for leaving its signed path.
        let bytes = if cfg!(windows) {
            std::fs::read(r"C:\Windows\System32\whoami.exe").unwrap()
        } else {
            b"#!/bin/sh\nexit 0\n".to_vec()
        };
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let url = serve(bytes);
        let root = tempfile::tempdir().unwrap();
        let client = reqwest::Client::new();
        let install = |version: &str, sha256: &str| {
            install_release(
                root.path().to_owned(),
                managed(None),
                "agent".into(),
                version.into(),
                sha256.into(),
                url.clone(),
                &client,
            )
        };
        assert_eq!(
            install("1.0.0", &"0".repeat(64)).await,
            Err("The download did not match its checksum".into())
        );
        let folder = root.path().join("1.0.0");
        assert_eq!(
            std::fs::read_dir(&folder).unwrap().count(),
            0,
            "no partial download is left"
        );
        assert_eq!(install("1.0.0", &sha256).await, Ok("installed"));
        assert_eq!(install("1.0.0", &sha256).await, Ok("already-installed"));
        assert_eq!(install("2.0.0", &sha256).await, Ok("installed"));
        assert_eq!(install("3.0.0", &sha256).await, Ok("installed"));
        let switched = switch(root.path(), &managed(None), "agent", "2.0.0", &[]).unwrap();
        assert_eq!(switched.pruned, vec!["1.0.0".to_owned()]);
        let switched = switch(root.path(), &managed(None), "agent", "3.0.0", &[]).unwrap();
        assert_eq!(switched.previous.as_deref(), Some("2.0.0"));
        assert!(switched.pruned.is_empty() && root.path().join("2.0.0").exists());
        let launched = program(root.path(), &managed(None), "agent", "3.0.0").unwrap();
        assert!(std::process::Command::new(launched)
            .status()
            .unwrap()
            .success());
    }

    #[tokio::test]
    async fn a_cancelled_install_leaves_no_partial_file() {
        // Sends part of a large body, then nothing more.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/release", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 4096]);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nabc");
            std::thread::sleep(Duration::from_secs(30));
        });
        let root = tempfile::tempdir().unwrap();
        let client = reqwest::Client::new();
        let install = install_release(
            root.path().to_owned(),
            managed(None),
            "agent".into(),
            "1.0.0".into(),
            "0".repeat(64),
            reqwest::Url::parse(&url).unwrap(),
            &client,
        );
        assert!(tokio::time::timeout(Duration::from_secs(2), install)
            .await
            .is_err());
        assert_eq!(
            std::fs::read_dir(root.path().join("1.0.0"))
                .unwrap()
                .count(),
            0
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_install_makes_no_folder_through_a_link() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("1.0.0")).unwrap();
        let client = reqwest::Client::new();
        let installed = install_release(
            root.path().to_owned(),
            managed(Some("bin/agent")),
            "agent".into(),
            "1.0.0".into(),
            "0".repeat(64),
            reqwest::Url::parse("http://127.0.0.1:9/release").unwrap(),
            &client,
        )
        .await;
        assert_eq!(installed, Err("The managed copy is a link".into()));
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn sweeping_removes_only_leftover_staging_and_downloads() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in [".tmp-1.0.0-a/bin", "1.0.0/bin", "keep"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
        }
        std::fs::write(root.join(".tmp-file"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("keep"), root.join(".tmp-link")).unwrap();
        for name in [".part-old", ".part-live", ".part-mine"] {
            std::fs::write(root.join(name), "x").unwrap();
        }
        for name in [".part-old", ".part-mine"] {
            std::fs::File::options()
                .write(true)
                .open(root.join(name))
                .unwrap()
                .set_modified(std::time::SystemTime::now() - LEFT * 2)
                .unwrap();
        }
        sweep_staging(root, &root.join(".part-mine"));
        assert!(!root.join(".part-old").exists());
        assert!(root.join(".part-live").is_file());
        assert!(root.join(".part-mine").is_file());
        assert!(!root.join(".tmp-1.0.0-a").exists());
        assert!(root.join("1.0.0/bin").is_dir());
        assert!(root.join(".tmp-file").is_file());
        #[cfg(unix)]
        assert!(root.join(".tmp-link").symlink_metadata().is_ok());
    }

    #[test]
    fn switching_keeps_what_others_need() {
        let root = tempfile::tempdir().unwrap();
        for version in ["1.0.0", "1.0.9", "1.1.0", "2.0.0", "2.1.305", "3.0.0"] {
            file(&root.path().join(version).join(name("agent")));
        }
        std::fs::write(root.path().join("current"), "1.0.9").unwrap();
        let switched = switch(
            root.path(),
            &managed(None),
            "agent",
            "2.0.0",
            &["2.1.305".into()],
        )
        .unwrap();
        assert_eq!(
            switched,
            Switched {
                previous: Some("1.0.9".into()),
                // 1.1.0 is older than 2.0.0 and not the one before it.
                pruned: vec!["1.0.0".into(), "1.1.0".into()],
                skipped: vec![],
            }
        );
        assert_eq!(read_current(root.path()).as_deref(), Some("2.0.0"));
        assert!(root.path().join("3.0.0").exists() && root.path().join("2.1.305").exists());
        assert_eq!(
            switch(root.path(), &managed(None), "agent", "9.9.9", &[]),
            Err(NOT_INSTALLED.into())
        );
    }

    #[cfg(windows)]
    #[test]
    fn switching_skips_a_version_still_running() {
        let root = tempfile::tempdir().unwrap();
        for version in ["1.5.0", "2.0.0"] {
            file(&root.path().join(version).join(name("agent")));
        }
        let running = root.path().join("1.0.0").join(name("agent"));
        std::fs::create_dir_all(running.parent().unwrap()).unwrap();
        std::fs::copy(r"C:\Windows\System32\PING.EXE", &running).unwrap();
        let mut child = std::process::Command::new(&running)
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::fs::write(root.path().join("current"), "1.5.0").unwrap();
        let switched = switch(root.path(), &managed(None), "agent", "2.0.0", &[]);
        let _ = child.kill();
        let _ = child.wait();
        let switched = switched.unwrap();
        assert_eq!(switched.skipped, vec!["1.0.0".to_owned()]);
        assert!(switched.pruned.is_empty());
        assert!(running.exists());
    }

    #[test]
    fn pins_are_versions_under_the_root() {
        let root = Path::new(if cfg!(windows) {
            "C:\\data\\agent"
        } else {
            "/data/agent"
        });
        let process = |path: &str| -> HostProcess {
            serde_json::from_value(serde_json::json!({
                "id": "pinned", "program": "agent",
                "artifact": { "path": path, "sha256": "a".repeat(64) }
            }))
            .unwrap()
        };
        let inside = root.join("2.1.305").join("agent");
        let processes = [
            process(inside.to_str().unwrap()),
            process(
                root.join("x")
                    .join("..")
                    .join("1.2")
                    .join("agent")
                    .to_str()
                    .unwrap(),
            ),
            process(root.join("not-a-version").join("agent").to_str().unwrap()),
            process(
                root.parent()
                    .unwrap()
                    .join("other")
                    .join("3")
                    .join("agent")
                    .to_str()
                    .unwrap(),
            ),
            // A sibling folder whose name starts with the root's.
            process(
                root.parent()
                    .unwrap()
                    .join("agent-extra")
                    .join("4")
                    .join("agent")
                    .to_str()
                    .unwrap(),
            ),
        ];
        assert_eq!(pinned(root, processes.iter()), vec!["2.1.305", "1.2"]);
    }

    #[test]
    fn locks_are_the_scripts_files() {
        let root = Path::new("/data/codex");
        assert_eq!(lock_path(root, "codex", ".lock"), Ok(root.join(".lock")));
        assert_eq!(
            lock_path(root, "codex", "codex-home.lock"),
            Ok(Path::new("/data/codex-home.lock").to_path_buf())
        );
        for name in [
            "home.lock",
            "codex.lock",
            "codex-../x.lock",
            "other-home.lock",
            "codex-home",
        ] {
            assert!(lock_path(root, "codex", name).is_err(), "{name}");
        }
    }

    #[test]
    fn a_held_lock_excludes_another_holder() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".lock");
        let held = hold(&path).unwrap();
        let other = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        assert!(matches!(
            other.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        drop(held);
        assert!(other.try_lock().is_ok());
    }

    /// The install scripts locked with Perl's `flock` on macOS; a build still
    /// running them must exclude this one.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_held_lock_excludes_the_scripts_perl_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".lock");
        let _held = hold(&path).unwrap();
        let status = std::process::Command::new("/usr/bin/perl")
            .args([
                "-MFcntl=:flock",
                "-e",
                "open(my $l, '>>', $ARGV[0]) or die; exit(flock($l, LOCK_EX | LOCK_NB) ? 0 : 3)",
            ])
            .arg(&path)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(3));
    }
}

#[cfg(test)]
mod lock_tests {
    use super::*;

    #[test]
    fn a_lock_taken_across_a_reload_is_released_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".lock");
        let locks = ManagedLocks::default();
        let page = locks.page();
        let kept = locks.keep(page, "a".into(), hold(&path).unwrap()).unwrap();
        locks.page_load();
        assert!(locks.held().locks.is_empty());
        // A hold that finishes after the reload is dropped, so the lock is free.
        assert_eq!(locks.keep(page, "a".into(), hold(&path).unwrap()), None);
        let again = locks.keep(locks.page(), "a".into(), hold(&path).unwrap());
        assert!(again.is_some_and(|handle| handle > kept));
    }
}

#[cfg(test)]
mod installed_tests {
    use super::*;
    use tauri::Manager as _;

    /// A mock app whose plugin manager has `test.managed` installed and
    /// enabled: a non-bundled plugin with a managed `tool` process.
    fn installed() -> (
        tempfile::TempDir,
        tauri::App<tauri::test::MockRuntime>,
        String,
    ) {
        let root = tempfile::tempdir().unwrap();
        let manager =
            buzzodz_plugins::Manager::open(Some(root.path().join("data")), "test", false).unwrap();
        let source = root.path().join("plugin");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
        std::fs::write(
            source.join("manifest.json"),
            serde_json::to_vec(&serde_json::json!({
                "id": "test.managed", "name": "Managed", "apiVersion": 1,
                "host": {
                    "networkOrigins": ["https://downloads.example"],
                    "processes": [
                        {"id": "tool", "program": "claude", "managed": {"dir": "claude-code"}}
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
            .unwrap();
        let revision = manager
            .install(&source)
            .unwrap()
            .plugins
            .into_iter()
            .find(|p| p.manifest.id == "test.managed")
            .unwrap()
            .revision;
        manager.change("enable", "test.managed").unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::PluginManager(Ok(manager)))
            .manage(crate::host_process::HostProcesses::default())
            .manage(ManagedLocks::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        (root, app, revision)
    }

    #[tokio::test]
    async fn an_installed_plugin_cant_install_switch_lock_or_launch_a_managed_copy() {
        let (_root, app, revision) = installed();
        let refused = |result: Result<_, String>| {
            assert_eq!(
                result.err().as_deref(),
                Some("Only a bundled plugin can run a managed copy")
            )
        };
        let call = || {
            (
                "test.managed".to_string(),
                revision.clone(),
                "tool".to_string(),
            )
        };
        let (id, rev, process) = call();
        refused(
            plugin_host_managed_install(
                app.state(),
                id,
                rev,
                process,
                serde_json::from_value(serde_json::json!({
                    "version": "1.0.0",
                    "url": "https://downloads.example/claude",
                    "sha256": "0".repeat(64),
                }))
                .unwrap(),
            )
            .await
            .map(|_| ()),
        );
        let (id, rev, process) = call();
        refused(
            plugin_host_managed_use(
                app.state(),
                id,
                rev,
                process,
                "1.0.0".into(),
                serde_json::from_value(serde_json::json!({ "lock": "install" })).unwrap(),
            )
            .await
            .map(|_| ()),
        );
        let (id, rev, process) = call();
        refused(
            plugin_host_managed_lock(app.state(), app.state(), id, rev, process, "install".into())
                .await
                .map(|_| ()),
        );
        let manager = app.state::<crate::PluginManager>();
        let manager = manager.0.as_ref().unwrap();
        refused(
            crate::host_process::declared_process(manager, "test.managed", &revision, "tool")
                .map(|_| ()),
        );
    }
}
