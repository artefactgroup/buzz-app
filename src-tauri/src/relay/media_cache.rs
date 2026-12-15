//! Relay images that survive navigation and relaunch.
//!
//! WebKit keeps no disk cache for custom-scheme responses, so every launch and
//! every lazy remount fetched each avatar and thumbnail again through a signed
//! relay read. Relay media is content-addressed (`/media/<sha256>…`), so a
//! cached response never goes stale; only a purge or the byte budget removes
//! it. Entries are grouped by community origin, so clearing or leaving one
//! community drops only its media, and a message's images also by channel, so
//! losing access to a channel drops its images with its saved messages. The
//! identity never changes within a process, and signing out deletes the whole
//! cache directory.
//!
//! Originals, such as full-size photos, and the relay's large variants are
//! saved beside the thumbnails of the same channel or community, so purges
//! drop them too. Their file names end in `.original` and count against a
//! separate, shorter-lived budget, so they cannot evict the avatars, emoji and
//! timeline images every view needs. Thumbnails and the emoji and medium
//! variants keep plain names, as older builds name thumbnails. Older builds
//! never read an `.original` file but still count and evict it. This build
//! reads the plain-named originals they save only when the relay can't serve a
//! variant of that original, such as offline; the copies age out with the
//! thumbnails.

use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Write as _},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime},
};
use url::Url;

/// The cache's folder in the app cache directory.
pub(crate) const DIR: &str = "media";
/// Bytes kept on disk for relay thumbnails, then for originals, before the
/// least recently used entries of each are deleted.
const BUDGETS: [u64; 2] = [256 * 1024 * 1024, 256 * 1024 * 1024];
/// Ends the file name of an original, the second budget's entries.
const ORIGINAL: &str = ".original";
/// Larger images are fetched each time, so one cannot take much of a budget.
pub(super) const ENTRY_MAX: usize = 16 * 1024 * 1024;
/// Originals not read for this long are deleted by the next scan. The first
/// save after launch starts one, so a launch served wholly from disk keeps
/// them.
const ORIGINAL_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const CLEARED: &str = ".cleared";
/// A hit refreshes its age at most this often, so reads rarely write.
const TOUCH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// How long a read waits for another read of the same entry before fetching
/// it too, so a stalled fetch cannot hold up later views of its image.
const TURN_WAIT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(crate) struct MediaCache(Arc<Inner>);

/// Which of a community's channels to forget the images of.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Channels {
    Only(Vec<String>),
    AllExcept(Vec<String>),
}

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// Relay variants drawn on every view of a conversation: thumbnails, emoji and
/// timeline (medium) images.
const LONG_TERM: [&str; 3] = [".thumb.", ".emoji.", ".medium."];

/// Anything opened on demand: what the uploader sent, such as a full-size
/// photo or a GIF, and the large variant the gallery shows.
fn is_original(url: &Url) -> bool {
    !LONG_TERM.iter().any(|variant| url.path().contains(variant))
}

/// Ends the name of every file saved for `url`, which picks its budget.
fn suffix(url: &Url) -> &'static str {
    if is_original(url) {
        ORIGINAL
    } else {
        ""
    }
}

/// A file in the cache: when it was last read, its size and where it is.
type Entry = (SystemTime, u64, PathBuf);

struct Inner {
    root: Option<PathBuf>,
    budgets: [u64; 2],
    state: Mutex<State>,
    /// Entries being fetched, each with the lock its fetch holds.
    fetching: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

#[derive(Default)]
struct State {
    /// Bumped by every purge; a fetch that began before it is not stored.
    generation: u64,
    /// Bytes on disk per budget as of the last scan, plus writes since.
    bytes: [u64; 2],
    /// Bytes ever written per budget, so a scan can add the writes it may
    /// have missed.
    written: [u64; 2],
    measured: bool,
    evicting: bool,
    /// Purges still deleting their folders, which a scan must not sweep.
    purging: usize,
}

impl MediaCache {
    /// Without a cache directory every read misses and nothing is stored.
    pub(crate) fn new(root: Option<PathBuf>) -> Self {
        Self::with_budgets(root, BUDGETS)
    }

    fn with_budgets(root: Option<PathBuf>, budgets: [u64; 2]) -> Self {
        Self(Arc::new(Inner {
            root,
            budgets,
            state: Mutex::default(),
            fetching: Mutex::default(),
        }))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn fetching(&self) -> MutexGuard<'_, HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> {
        self.0
            .fetching
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Waits up to `TURN_WAIT` for any other read of the same entry to
    /// finish, so concurrent views of an image that is not saved yet download
    /// it once. Taken after a `get` misses, and held until the fetched
    /// response is stored or refused.
    pub(super) async fn turn(&self, url: &Url, channel: Option<&str>) -> Option<Turn> {
        let path = self.path(url, channel)?;
        let lock = self.fetching().entry(path.clone()).or_default().clone();
        Some(Turn {
            held: tokio::time::timeout(TURN_WAIT, lock.lock_owned())
                .await
                .ok(),
            cache: self.clone(),
            path,
        })
    }

    fn partition(&self, origin: &Url) -> Option<PathBuf> {
        Some(
            self.0
                .root
                .as_ref()?
                .join(digest(&origin.origin().ascii_serialization())),
        )
    }

    /// A channel's images sit in a folder of the community's.
    fn path(&self, url: &Url, channel: Option<&str>) -> Option<PathBuf> {
        self.named(url, channel, suffix(url))
    }

    fn named(&self, url: &Url, channel: Option<&str>, suffix: &str) -> Option<PathBuf> {
        let mut path = self.partition(url)?;
        if let Some(channel) = channel {
            path.push(digest(channel));
        }
        Some(path.join(digest(url.as_str()) + suffix))
    }

    /// Taken before a fetch and passed to `put`.
    pub(super) fn ticket(&self) -> u64 {
        self.lock().generation
    }

    /// The cached `Content-Type` and body for `url`.
    pub(super) fn get(&self, url: &Url, channel: Option<&str>) -> Option<(String, Vec<u8>)> {
        self.read_path(&self.path(url, channel)?)
    }

    /// The copy of original `url` that builds before the originals' budget
    /// saved under a plain name.
    pub(super) fn get_legacy(&self, url: &Url, channel: Option<&str>) -> Option<(String, Vec<u8>)> {
        self.read_path(&self.named(url, channel, "")?)
    }

    fn read_path(&self, path: &Path) -> Option<(String, Vec<u8>)> {
        let mut bytes = fs::read(path).ok()?;
        let split = bytes.iter().position(|&b| b == b'\n')?;
        let kind = std::str::from_utf8(&bytes[..split]).ok()?.to_owned();
        bytes.drain(..=split);
        let stale = fs::metadata(path)
            .and_then(|meta| meta.modified())
            .is_ok_and(|at| at.elapsed().is_ok_and(|age| age > TOUCH_AFTER));
        if stale {
            let _ = fs::File::options()
                .write(true)
                .open(path)
                .and_then(|file| file.set_modified(SystemTime::now()));
        }
        Some((kind, bytes))
    }

    /// The first of `keys` that is saved, read off the async runtime.
    pub(super) async fn read(
        &self,
        keys: &[Url],
        channel: Option<&str>,
    ) -> Option<(String, Vec<u8>)> {
        let (cache, keys, channel) = (self.clone(), keys.to_vec(), channel.map(str::to_owned));
        tauri::async_runtime::spawn_blocking(move || {
            keys.iter()
                .find_map(|key| cache.get(key, channel.as_deref()))
        })
        .await
        .ok()?
    }

    /// Stores a complete image response unless a purge ran since `ticket`.
    /// Returns whether the cache is due a [`scan`](Self::scan).
    pub(super) fn put(
        &self,
        url: &Url,
        channel: Option<&str>,
        ticket: u64,
        kind: &str,
        body: &[u8],
    ) -> io::Result<bool> {
        let Some(path) = self.path(url, channel) else {
            return Ok(false);
        };
        let Some(dir) = path.parent().filter(|_| body.len() <= ENTRY_MAX) else {
            return Ok(false);
        };
        fs::create_dir_all(dir)?;
        // Written whole and synced, then renamed: entries are never refetched,
        // so a torn one would be served until evicted. A temporary file
        // orphaned by a crash ages out with the entries beside it, and counts
        // against their budget meanwhile.
        let mut file = tempfile::Builder::new()
            .prefix(".tmp")
            .suffix(suffix(url))
            .tempfile_in(dir)?;
        file.write_all(kind.as_bytes())?;
        file.write_all(b"\n")?;
        file.write_all(body)?;
        file.as_file().sync_data()?;
        let size = (kind.len() + 1 + body.len()) as u64;
        let mut state = self.lock();
        if state.generation != ticket {
            return Ok(false);
        }
        file.persist(&path).map_err(|error| error.error)?;
        let bucket = usize::from(is_original(url));
        state.bytes[bucket] += size;
        state.written[bucket] += size;
        let over = state
            .bytes
            .iter()
            .zip(self.0.budgets)
            .any(|(bytes, budget)| *bytes > budget);
        let scan = (!state.measured || over) && !state.evicting;
        state.evicting |= scan;
        Ok(scan)
    }

    /// Measures the cache and, over budget, deletes the least recently used
    /// entries. Run after a `put` that asks for it, once waiting reads have
    /// been released.
    pub(super) fn scan(&self) {
        let Some(root) = self.0.root.as_ref() else {
            return;
        };
        let start = self.lock().written;
        let total = self.trim(root);
        self.settle(start, total);
    }

    /// The bytes left on disk per budget after deleting the least recently
    /// used entries over it. Runs without the lock, so writes may land
    /// meanwhile.
    fn trim(&self, root: &Path) -> [u64; 2] {
        let (originals, thumbnails): (Vec<_>, Vec<_>) = self
            .entries(root)
            .into_iter()
            .partition(|(_, _, path)| path.to_string_lossy().ends_with(ORIGINAL));
        [
            shed(thumbnails, self.0.budgets[0]),
            shed(expire(originals), self.0.budgets[1]),
        ]
    }

    /// Every entry in the cache.
    fn entries(&self, root: &Path) -> Vec<Entry> {
        let mut entries = Vec::new();
        for dir in fs::read_dir(root).into_iter().flatten().flatten() {
            if !dir.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            // A purge's leftovers, if it was interrupted. Swept under the lock
            // while no purge runs, so a running purge's folder is never taken.
            if dir.file_name().to_string_lossy().starts_with(CLEARED) {
                if self.lock().purging == 0 {
                    let _ = fs::remove_dir_all(dir.path());
                }
                continue;
            }
            // A community's entries and its channels' folders.
            collect(&dir.path(), 1, &mut entries);
        }
        entries
    }

    /// Records a scan that began when `written` was `start`. A write the scan
    /// also saw counts twice, which only brings the next scan sooner.
    fn settle(&self, start: [u64; 2], total: [u64; 2]) {
        let mut state = self.lock();
        state.bytes = [0, 1].map(|bucket| total[bucket] + (state.written[bucket] - start[bucket]));
        state.measured = true;
        state.evicting = false;
    }

    /// Bytes saved for one community.
    pub(crate) fn usage(&self, origin: &Url) -> u64 {
        let files = |dir: &Path| -> u64 {
            fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|file| file.metadata().ok())
                .filter(|meta| !meta.is_dir())
                .map(|meta| meta.len())
                .sum()
        };
        // A community's own entries and its channels' folders.
        let size = |dir: &Path| -> u64 {
            let channels: u64 = fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|channel| files(&channel.path()))
                .sum();
            files(dir) + channels
        };
        self.partition(origin).map_or(0, |own| size(&own))
    }

    /// Forgets one community's media. Fetches already in flight are not stored.
    pub(crate) fn clear(&self, origin: &Url) -> io::Result<()> {
        self.discard(origin, |partition| vec![partition.to_owned()])
    }

    /// Forgets the images saved from some of a community's channels. Fetches
    /// already in flight are not stored.
    pub(crate) fn forget(&self, origin: &Url, channels: Channels) -> io::Result<()> {
        let (ids, keep) = match channels {
            Channels::Only(ids) => (ids, false),
            Channels::AllExcept(ids) => (ids, true),
        };
        let digests: HashSet<_> = ids.iter().map(|id| digest(id)).collect();
        self.discard(origin, |partition| {
            fs::read_dir(partition)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|dir| dir.file_type().is_ok_and(|kind| kind.is_dir()))
                .filter(|dir| digests.contains(&*dir.file_name().to_string_lossy()) != keep)
                .map(|dir| dir.path())
                .collect()
        })
    }

    /// Deletes the folders `select` picks from a community's.
    fn discard(&self, origin: &Url, select: impl FnOnce(&Path) -> Vec<PathBuf>) -> io::Result<()> {
        let Some(partition) = self.partition(origin) else {
            return Ok(());
        };
        let (trash, moved) = {
            let mut state = self.lock();
            state.generation += 1;
            state.measured = false;
            let dirs: Vec<_> = select(&partition)
                .into_iter()
                .filter(|dir| dir.exists())
                .collect();
            let Some(root) = self.0.root.as_ref().filter(|_| !dirs.is_empty()) else {
                return Ok(());
            };
            // Moved aside under the lock, so no write lands in them; deleting
            // many small files then runs without blocking media requests.
            let trash = tempfile::Builder::new().prefix(CLEARED).tempdir_in(root)?;
            let moved = dirs
                .iter()
                .enumerate()
                .try_for_each(|(index, dir)| fs::rename(dir, trash.path().join(index.to_string())));
            state.purging += 1;
            (trash, moved)
        };
        let closed = trash.close();
        self.lock().purging -= 1;
        moved.and(closed)
    }
}

/// Deletes the originals not read for `ORIGINAL_MAX_AGE` and returns the rest.
fn expire(originals: Vec<Entry>) -> Vec<Entry> {
    let Some(cutoff) = SystemTime::now().checked_sub(ORIGINAL_MAX_AGE) else {
        return originals;
    };
    originals
        .into_iter()
        .filter(|(at, _, path)| *at >= cutoff || fs::remove_file(path).is_err())
        .collect()
}

/// The bytes `entries` leave on disk after deleting the least recently used
/// ones over `budget`.
fn shed(mut entries: Vec<Entry>, budget: u64) -> u64 {
    let mut total: u64 = entries.iter().map(|(_, len, _)| len).sum();
    if total <= budget {
        return total;
    }
    // Down to 80%, so a full cache is not rescanned on every write.
    let low = budget / 10 * 8;
    entries.sort_unstable_by_key(|(at, _, _)| *at);
    for (_, len, path) in entries {
        if total <= low {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total -= len;
        }
    }
    total
}

/// Adds the files in `dir`, and in its folders `depth` levels down, to
/// `entries`.
fn collect(dir: &Path, depth: u8, entries: &mut Vec<Entry>) {
    for file in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(meta) = file.metadata() else { continue };
        if !meta.is_dir() {
            let at = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            entries.push((at, meta.len(), file.path()));
        } else if depth > 0 {
            collect(&file.path(), depth - 1, entries);
        }
    }
}

/// One read of an entry at a time; see [`MediaCache::turn`].
pub(super) struct Turn {
    /// `None` when the wait for another read timed out.
    held: Option<tokio::sync::OwnedMutexGuard<()>>,
    cache: MediaCache,
    path: PathBuf,
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut fetching = self.cache.fetching();
        drop(self.held.take());
        // Held only by the map, so no read has the entry or waits for it.
        let idle = fetching
            .get(&self.path)
            .is_some_and(|lock| Arc::strong_count(lock) == 1);
        if idle {
            fetching.remove(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(name: &str) -> Url {
        Url::parse(&format!(
            "https://relay.example.org/media/{}.thumb.webp",
            name.repeat(64)
        ))
        .unwrap()
    }

    impl MediaCache {
        /// Saves as `cached_media` does, scanning when `put` asks for it.
        fn save(&self, url: &Url, channel: Option<&str>, kind: &str, body: &[u8]) {
            if self.put(url, channel, self.ticket(), kind, body).unwrap() {
                self.scan();
            }
        }
    }

    fn photo(name: &str) -> Url {
        Url::parse(&format!(
            "https://relay.example.org/media/{}.jpg",
            name.repeat(64)
        ))
        .unwrap()
    }

    #[test]
    fn stores_and_reads_back_an_image() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        assert!(cache.get(&url("a"), None).is_none());
        cache.save(&url("a"), None, "image/webp", b"bytes\nmore");
        assert_eq!(
            cache.get(&url("a"), None),
            Some(("image/webp".into(), b"bytes\nmore".to_vec()))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_read_holds_up_others_only_briefly() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        let stalled = cache.turn(&url("a"), None).await;
        let start = tokio::time::Instant::now();
        let next = cache.turn(&url("a"), None).await.unwrap();
        assert_eq!(start.elapsed(), TURN_WAIT);
        assert!(next.held.is_none());
        drop(next);
        assert_eq!(cache.fetching().len(), 1);
        drop(stalled);
        assert!(cache.fetching().is_empty());
    }

    #[test]
    fn clearing_a_community_keeps_others_and_drops_in_flight_fetches() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        let other = Url::parse(&format!(
            "https://other.example.org/media/{}",
            "b".repeat(64)
        ))
        .unwrap();
        cache.save(&url("a"), None, "image/webp", b"a");
        cache.save(&other, None, "image/png", b"b");
        let in_flight = cache.ticket();
        cache
            .clear(&Url::parse("https://relay.example.org").unwrap())
            .unwrap();
        assert!(cache.get(&url("a"), None).is_none());
        assert!(cache.get(&other, None).is_some());
        cache
            .put(&url("c"), None, in_flight, "image/webp", b"c")
            .unwrap();
        assert!(cache.get(&url("c"), None).is_none());
        cache.save(&url("c"), None, "image/webp", b"c");
        assert!(cache.get(&url("c"), None).is_some());
    }

    #[test]
    fn evicts_least_recently_used_entries_over_budget() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::with_budgets(Some(dir.path().into()), [160, BUDGETS[1]]);
        let old = SystemTime::now() - Duration::from_secs(3 * 24 * 60 * 60);
        // `b` is a message's image, so it counts from its channel's folder.
        let channel = |name| (name == "b").then_some("channel");
        for name in ["a", "b", "c"] {
            cache.save(&url(name), channel(name), "image/webp", &[0; 30]);
        }
        // Each entry is 41 bytes. `a` is older but was read again; `b` was not.
        for name in ["a", "b"] {
            let path = cache.path(&url(name), channel(name)).unwrap();
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        assert!(cache.get(&url("a"), None).is_some());
        cache.save(&url("d"), None, "image/webp", &[0; 30]);
        assert!(cache.get(&url("b"), Some("channel")).is_none());
        for name in ["a", "c", "d"] {
            assert!(cache.get(&url(name), None).is_some(), "{name}");
        }
    }

    #[test]
    fn originals_are_saved_without_evicting_thumbnails() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::with_budgets(Some(dir.path().into()), [100, 8 << 20]);
        let large = vec![0; 3 << 20];
        cache.save(&url("a"), None, "image/webp", &[0; 30]);
        // Emoji are small originals; photos are large ones.
        for (name, body) in [
            ("e", &[0; 30][..]),
            ("f", &[0; 30]),
            ("b", &large),
            ("c", &large),
            ("d", &large),
        ] {
            cache.save(&photo(name), Some("channel"), "image/jpeg", body);
        }
        assert!(cache.get(&url("a"), None).is_some());
        let saved = cache.get(&photo("d"), Some("channel"));
        assert_eq!(
            saved.map(|(kind, body)| (kind, body.len())),
            Some(("image/jpeg".into(), large.len()))
        );
        let photos = ["b", "c", "d"].map(|name| cache.get(&photo(name), Some("channel")).is_some());
        assert_eq!(photos.iter().filter(|kept| **kept).count(), 2);
    }

    #[test]
    fn emoji_and_medium_variants_keep_plain_names_and_large_ones_count_as_originals() {
        let cache = MediaCache::new(Some(PathBuf::from("/cache")));
        let saved = |name: &str| {
            let url = format!("https://relay.example.org/media/{}.{name}", "a".repeat(64));
            let path = cache.path(&Url::parse(&url).unwrap(), None).unwrap();
            path.to_string_lossy().ends_with(ORIGINAL)
        };
        for (name, original) in [
            ("thumb.webp", false),
            ("emoji.webp", false),
            ("medium.webp", false),
            ("large.webp", true),
            ("png", true),
        ] {
            assert_eq!(saved(name), original, "{name}");
        }
    }

    #[test]
    fn originals_unread_for_a_week_are_dropped_by_the_first_save_after_launch() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        for name in ["a", "b"] {
            cache.save(&photo(name), Some("channel"), "image/jpeg", &[0; 30]);
        }
        let old = SystemTime::now() - ORIGINAL_MAX_AGE - Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(cache.path(&photo("a"), Some("channel")).unwrap())
            .unwrap()
            .set_modified(old)
            .unwrap();
        let relaunched = MediaCache::new(Some(dir.path().into()));
        relaunched.save(&url("c"), None, "image/webp", &[0; 30]);
        assert!(relaunched.get(&photo("a"), Some("channel")).is_none());
        assert!(relaunched.get(&photo("b"), Some("channel")).is_some());
    }

    #[test]
    fn a_write_during_an_eviction_scan_still_counts() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::with_budgets(Some(dir.path().into()), [1000, BUDGETS[1]]);
        cache.save(&url("a"), None, "image/webp", &[0; 30]);
        // A scan that sees only `a`, while `b` is written before it settles.
        cache.lock().evicting = true;
        let start = cache.lock().written;
        let total = cache.trim(dir.path());
        cache.save(&url("b"), None, "image/webp", &[0; 30]);
        cache.settle(start, total);
        assert_eq!(cache.lock().bytes, [82, 0]);
    }

    #[test]
    fn a_scan_sweeps_an_interrupted_purge_but_not_a_running_one() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        let trash = dir.path().join(format!("{CLEARED}-a"));
        fs::create_dir(&trash).unwrap();
        cache.lock().purging = 1;
        cache.scan();
        assert!(trash.exists());
        cache.lock().purging = 0;
        cache.scan();
        assert!(!trash.exists());
    }

    #[test]
    fn forgets_only_the_selected_channels_images() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        let community = Url::parse("https://relay.example.org").unwrap();
        for channel in [None, Some("kept"), Some("lost"), Some("left")] {
            cache.save(&url("a"), channel, "image/webp", b"a");
        }
        let in_flight = cache.ticket();
        cache
            .forget(&community, Channels::Only(vec!["lost".into()]))
            .unwrap();
        assert!(cache.get(&url("a"), Some("lost")).is_none());
        assert!(cache.get(&url("a"), Some("left")).is_some());
        cache
            .put(&url("b"), Some("kept"), in_flight, "image/webp", b"b")
            .unwrap();
        assert!(cache.get(&url("b"), Some("kept")).is_none());
        cache
            .forget(&community, Channels::AllExcept(vec!["kept".into()]))
            .unwrap();
        assert!(cache.get(&url("a"), Some("left")).is_none());
        assert!(cache.get(&url("a"), Some("kept")).is_some());
        // Avatars and emoji belong to no channel.
        assert!(cache.get(&url("a"), None).is_some());
    }

    #[test]
    fn reports_one_communitys_saved_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::with_budgets(Some(dir.path().into()), [1000, BUDGETS[1]]);
        let relay = Url::parse("https://relay.example.org").unwrap();
        let other = Url::parse(&format!(
            "https://other.example.org/media/{}",
            "b".repeat(64)
        ))
        .unwrap();
        assert_eq!(cache.usage(&relay), 0);
        cache.save(&url("a"), Some("channel"), "image/webp", &[0; 30]);
        cache.save(&other, None, "image/png", &[0; 9]);
        assert_eq!(cache.usage(&relay), 41);
        cache.clear(&relay).unwrap();
        assert_eq!(cache.usage(&relay), 0);
    }

    #[test]
    fn skips_oversized_entries_and_missing_directories() {
        let dir = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(Some(dir.path().into()));
        cache.save(&url("a"), None, "image/png", &vec![0; ENTRY_MAX + 1]);
        assert!(cache.get(&url("a"), None).is_none());
        let none = MediaCache::new(None);
        none.save(&url("a"), None, "image/png", b"a");
        assert!(none.get(&url("a"), None).is_none());
    }
}
