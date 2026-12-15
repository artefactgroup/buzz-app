//! Why each recent sign-in ended, and when, so Settings can say what
//! happened instead of only asking the person to sign in again. Each entry
//! holds a reason code, a failure code and a time, and, for a saved sign-in
//! that couldn't be used, the random id this device gave its saved record.
//! Never an email, a token, or anything else from the session.
//!
//! Every Buzz copy on a profile shares the list. Each change reads the list
//! on disk, adds to it and replaces it under a lock the other copies take
//! too, so no copy writes over entries another added since it started. A
//! session every copy sees end is one entry: only the copy whose removal of
//! its saved record wins adds it (`State::ending`).

use serde::{Deserialize, Serialize};
use std::io::Write as _;
use std::path::Path;

/// How many endings are kept, newest last.
const KEPT: usize = 10;
/// A file larger than this is not ours; it is ignored and replaced.
const LIMIT: u64 = 16 * 1024;
/// How long a run of checks that can't finish stays one entry, in seconds,
/// from its saved entry. A day covers retries, several copies and several
/// launches in one offline stretch, but a check that fails on a later day
/// (offline on Monday, then again on Friday) is listed again, with its own
/// time. A stretch of failed checks lasting days adds about one entry a day.
pub(super) const RUN: i64 = 24 * 60 * 60;

/// Whether a check that can't finish at `later` is in the same run as one
/// at `earlier` (`RUN`). One dated after it, as after a clock set back, is
/// not: a wrong clock can't hide later checks.
pub(super) fn same_run(earlier: i64, later: i64) -> bool {
    (0..RUN).contains(&(later - earlier))
}

/// Why a sign-in ended (or, for `NotConfirmed`, could not be checked).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Reason {
    /// The session reached the end of its fixed lifetime.
    Expired,
    /// The sign-in server said the session is no longer valid.
    EndedByServer,
    /// The person signed out on this device.
    SignedOut,
    /// Buzz found the session already ending: its record was marked for
    /// removal, by another copy of Buzz or before a restart, whether by a
    /// sign-out, an expiry or the server, and the removal never finished.
    /// Which one is not known.
    AlreadyEnded,
    /// A saved sign-in could not be checked (network, clock or storage); it
    /// was kept, and checked again.
    NotConfirmed,
    /// A saved sign-in can't be used here: its device key is missing, it was
    /// saved for another way of signing in than the server's now (with or
    /// without a device key), or the server keeps refusing this device's
    /// proof. It stays saved until a new sign-in replaces it, so it is not
    /// listed again while its entry is kept (`Ending::record`).
    Unusable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Ending {
    /// RFC 3339, UTC, whole seconds.
    pub(crate) at: String,
    pub(crate) reason: Reason,
    /// The failure code that came with it, when one did.
    pub(crate) failure: Option<String>,
    /// For `Unusable`: the saved record's revision, a random id made on this
    /// device, so other copies and later launches don't list it again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) record: Option<String>,
}

impl Ending {
    /// An ending at `at` (Unix seconds); none for a time out of range.
    fn at(at: i64, reason: Reason, failure: Option<&str>) -> Option<Self> {
        Some(Self {
            at: chrono::DateTime::from_timestamp(at, 0)?
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            reason,
            failure: failure.map(Into::into),
            record: None,
        })
    }

    /// That the saved sign-in whose record has revision `record` couldn't
    /// be used at `at`, for `failure`.
    pub(super) fn unusable(at: i64, failure: &str, record: &str) -> Option<Self> {
        let ending = Self::at(at, Reason::Unusable, Some(failure))?;
        let record = Some(record.into());
        Some(Self { record, ..ending })
    }

    /// Whether it is one this version saves: a real time, a failure that is
    /// a code and a record that is a revision.
    fn is_valid(&self) -> bool {
        chrono::DateTime::parse_from_rfc3339(&self.at).is_ok()
            && self.failure.as_ref().is_none_or(|code| {
                code.len() <= 64 && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
            })
            && self
                .record
                .as_ref()
                .is_none_or(|record| uuid::Uuid::parse_str(record).is_ok())
    }
}

/// The endings saved at `path`; none when it is missing or unreadable.
/// Copies of Buzz on different versions share the file, so each entry is
/// read on its own: one this version doesn't know (a newer reason or field)
/// is left out, and the others are kept.
pub(super) fn load(path: Option<&Path>) -> Vec<Ending> {
    saved(path).unwrap_or_default()
}

/// The endings saved at `path`, or `None` when none can be read, so a copy
/// can show what another copy saved without losing its own list. A list
/// that was saved never empties, so an empty one means nothing to show.
pub(super) fn saved(path: Option<&Path>) -> Option<Vec<Ending>> {
    let endings = known(&read(path?).ok()?);
    (!endings.is_empty()).then_some(endings)
}

/// The entries saved at `path`, each as saved, including those this
/// version doesn't know, so a save keeps them for the copy that wrote them.
/// None when the file is missing, too large to be ours, or not a list; any
/// other failure to read it is an error, since the list may still be there.
fn read(path: &Path) -> std::io::Result<Vec<serde_json::Value>> {
    let bytes = match std::fs::metadata(path) {
        Ok(meta) if meta.len() > LIMIT => return Ok(Vec::new()),
        Ok(_) => std::fs::read(path),
        Err(error) => Err(error),
    };
    match bytes {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

/// The newest of `entries` this version knows.
fn known(entries: &[serde_json::Value]) -> Vec<Ending> {
    let mut endings: Vec<Ending> = entries
        .iter()
        .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
        .collect();
    endings.retain(Ending::is_valid);
    keep_newest(&mut endings);
    endings
}

/// Adds an ending at `at` (Unix seconds) to the list saved at `path`, and
/// sets `endings` to the list as saved: every copy's entries and this one.
/// When the list can't be saved, the entry is still added to `endings`,
/// and kept while the list is read again (`with_unsaved`), until the next
/// save that succeeds sets `endings` to the saved list, which doesn't hold
/// it. A check that couldn't finish joins a run as `save` would join it,
/// in the saved list or, unsaved, in `endings`.
pub(super) fn push(
    endings: &mut Vec<Ending>,
    path: Option<&Path>,
    at: i64,
    reason: Reason,
    failure: Option<&str>,
) {
    if let Some(ending) = Ending::at(at, reason, failure) {
        add(endings, path, ending);
    }
}

/// Adds `ending` as `push` adds one. A saved sign-in that couldn't be used
/// (`Ending::unusable`) stays saved, so every copy and every launch finds it
/// again: it is listed once, and not added again while an entry for its
/// record is kept.
pub(super) fn add(endings: &mut Vec<Ending>, path: Option<&Path>, ending: Ending) {
    let saved = path.map(|path| save(path, ending.clone()));
    match saved {
        Some(Ok(saved)) => *endings = saved,
        failed => {
            if repeats(endings.last(), endings, &ending) {
                return;
            }
            if failed.is_some() {
                eprintln!("Buzz could not save why the sign-in ended");
            }
            endings.push(ending);
            keep_newest(endings);
        }
    }
}

/// Reads, adds to and replaces the list at `path` while holding its lock.
/// A check that couldn't finish right after another saved one, by any copy
/// or before a restart and whatever held either up, is not added: a run of
/// them is one entry, from its first, until another ending is saved or a
/// day has passed since that entry (`RUN`). Nor is a saved sign-in that
/// couldn't be used whose record is listed already.
/// The new list is written beside it and renamed over it, so a reader sees
/// the old list or the new one, never part of either.
fn save(path: &Path, ending: Ending) -> std::io::Result<Vec<Ending>> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("endings-lock"))?;
    lock.lock()?;
    let mut entries = read(path)?;
    let newest = entries
        .last()
        .and_then(|entry| serde_json::from_value::<Ending>(entry.clone()).ok());
    if repeats(newest.as_ref(), &known(&entries), &ending) {
        return Ok(known(&entries));
    }
    entries.push(serde_json::to_value(ending).map_err(std::io::Error::other)?);
    keep_newest(&mut entries);
    let bytes = serde_json::to_vec(&entries).map_err(std::io::Error::other)?;
    let next = path.with_extension("endings-new");
    let mut file = std::fs::File::create(&next)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    std::fs::rename(&next, path)?;
    Ok(known(&entries))
}

/// Whether `next` is listed already in `listed`, whose last entry is
/// `newest`: as part of a run of checks that couldn't finish, or as the
/// saved sign-in that couldn't be used.
fn repeats(newest: Option<&Ending>, listed: &[Ending], next: &Ending) -> bool {
    still_unconfirmed(newest, next) || record_listed(listed, next)
}

/// Whether `next` is a saved sign-in that couldn't be used and `listed`
/// already has an entry for its record.
fn record_listed(listed: &[Ending], next: &Ending) -> bool {
    next.record.is_some() && listed.iter().any(|ending| ending.record == next.record)
}

/// Whether `next` is a check that couldn't finish and `newest`, the last
/// entry listed, is one listed less than a day before it (`RUN`).
fn still_unconfirmed(newest: Option<&Ending>, next: &Ending) -> bool {
    next.reason == Reason::NotConfirmed
        && newest
            .filter(|newest| newest.reason == Reason::NotConfirmed)
            .and_then(|newest| Some(same_run(seconds(newest)?, seconds(next)?)))
            .unwrap_or(false)
}

fn seconds(ending: &Ending) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(&ending.at)
        .ok()
        .map(|at| at.timestamp())
}

/// The `saved` list as this copy shows it: with the entries of `shown`
/// newer than every saved one, which this copy couldn't save, or saved
/// after `saved` was read; but not one for a record another copy listed.
pub(super) fn with_unsaved(mut saved: Vec<Ending>, shown: &[Ending]) -> Vec<Ending> {
    // The latest time, not the last entry's: a clock set back saves an
    // older time last.
    let newest = saved
        .iter()
        .map(|ending| ending.at.clone())
        .max()
        .unwrap_or_default();
    let unsaved: Vec<_> = shown
        .iter()
        .filter(|ending| ending.at > newest && !record_listed(&saved, ending))
        .cloned()
        .collect();
    saved.extend(unsaved);
    keep_newest(&mut saved);
    saved
}

fn keep_newest<T>(entries: &mut Vec<T>) {
    let excess = entries.len().saturating_sub(KEPT);
    entries.drain(..excess);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_newest_ten_each_on_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        let mut endings = Vec::new();
        // Two sign-outs at different times are two entries.
        push(&mut endings, Some(&path), 0, Reason::SignedOut, None);
        push(&mut endings, Some(&path), 1, Reason::SignedOut, None);
        assert_eq!(endings.len(), 2);
        for at in 2..20 {
            push(&mut endings, Some(&path), at, Reason::Expired, None);
        }
        assert_eq!(endings.len(), KEPT);
        assert_eq!(endings.last().unwrap().at, "1970-01-01T00:00:19Z");
        assert_eq!(load(Some(&path)), endings);
    }

    /// A list saved after the clock was set back shows each saved entry
    /// once, and the unsaved ones after it.
    #[test]
    fn a_list_saved_after_the_clock_went_back_shows_each_entry_once() {
        let ending = |at: &str| Ending {
            at: at.into(),
            reason: Reason::NotConfirmed,
            failure: None,
            record: None,
        };
        let saved = vec![
            ending("2026-12-07T10:00:00Z"),
            ending("2026-12-07T09:00:00Z"),
        ];
        assert_eq!(with_unsaved(saved.clone(), &saved), saved);
        let shown = [saved.clone(), vec![ending("2026-12-07T11:00:00Z")]].concat();
        assert_eq!(with_unsaved(saved, &shown), shown);
    }

    /// Two copies of Buzz each loaded the list when they started; each one's
    /// later entries survive the other's.
    #[test]
    fn copies_of_buzz_keep_each_others_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        let mut first = load(Some(&path));
        let mut second = load(Some(&path));
        push(&mut first, Some(&path), 1, Reason::SignedOut, None);
        push(&mut second, Some(&path), 2, Reason::Expired, None);
        let reasons = |endings: &[Ending]| endings.iter().map(|e| e.reason).collect::<Vec<_>>();
        assert_eq!(reasons(&second), [Reason::SignedOut, Reason::Expired]);
        assert_eq!(reasons(&load(Some(&path))), reasons(&second));
        // Writers on many threads lose nothing either.
        let threads: Vec<_> = (0..8)
            .map(|at| {
                let path = path.clone();
                std::thread::spawn(move || {
                    push(
                        &mut Vec::new(),
                        Some(&path),
                        10 + at,
                        Reason::SignedOut,
                        None,
                    )
                })
            })
            .collect();
        threads
            .into_iter()
            .for_each(|thread| thread.join().unwrap());
        assert_eq!(load(Some(&path)).len(), KEPT);
    }

    /// Checks that can't finish, from any copy, before and after a restart
    /// and for whatever reason, are one entry until another ending is saved
    /// or a day has passed since that entry.
    #[test]
    fn a_run_of_checks_that_cannot_finish_is_one_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        let unconfirmed = |endings: &mut Vec<Ending>, at, code| {
            push(endings, Some(&path), at, Reason::NotConfirmed, Some(code));
        };
        let mut first = load(Some(&path));
        let mut second = load(Some(&path));
        // The network flips between two codes on this copy's retries.
        unconfirmed(&mut first, 1, "network-unavailable");
        unconfirmed(&mut first, 2, "network-timeout");
        unconfirmed(&mut first, 3, "network-unavailable");
        // The other copy can't check either, for another reason.
        unconfirmed(&mut second, 4, "storage-busy");
        // Both quit; the next launch is still offline.
        drop((first, second));
        let mut restarted = load(Some(&path));
        unconfirmed(&mut restarted, 5, "network-timeout");
        let saved = vec![Ending {
            at: "1970-01-01T00:00:01Z".into(),
            reason: Reason::NotConfirmed,
            failure: Some("network-unavailable".into()),
            record: None,
        }];
        assert_eq!(restarted, saved);
        assert_eq!(load(Some(&path)), saved);
        // Another ending ends the run; the next check that can't finish
        // is a new entry.
        push(&mut restarted, Some(&path), 6, Reason::Expired, None);
        unconfirmed(&mut restarted, 7, "clock-unavailable");
        let reasons: Vec<_> = load(Some(&path)).iter().map(|e| e.reason).collect();
        assert_eq!(
            reasons,
            [Reason::NotConfirmed, Reason::Expired, Reason::NotConfirmed]
        );
        // A day after that entry, a check that can't finish is a new one.
        unconfirmed(&mut restarted, 7 + RUN - 1, "network-timeout");
        assert_eq!(load(Some(&path)).len(), 3);
        unconfirmed(&mut restarted, 7 + RUN, "network-timeout");
        assert_eq!(load(Some(&path)).len(), 4);
        // So is one dated before it, after the clock was set back.
        unconfirmed(&mut restarted, 8, "clock-unavailable");
        assert_eq!(load(Some(&path)).len(), 5);
    }

    /// Without a list, or when it can't be saved, a run of checks that
    /// can't finish is still one entry in this copy until another ending,
    /// or a day after it.
    #[test]
    fn an_unsaved_run_of_checks_that_cannot_finish_is_one_entry() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("not-a-folder");
        std::fs::write(&file, b"").unwrap();
        let unsaved = file.join("account.endings");
        for path in [None, Some(unsaved.as_path())] {
            let mut endings = Vec::new();
            let unconfirmed = |endings: &mut Vec<Ending>, at| {
                push(
                    endings,
                    path,
                    at,
                    Reason::NotConfirmed,
                    Some("network-timeout"),
                );
            };
            unconfirmed(&mut endings, 1);
            unconfirmed(&mut endings, 2);
            push(&mut endings, path, 3, Reason::Expired, None);
            unconfirmed(&mut endings, 4);
            unconfirmed(&mut endings, 4 + RUN);
            let reasons: Vec<_> = endings.iter().map(|e| e.reason).collect();
            assert_eq!(
                reasons,
                [
                    Reason::NotConfirmed,
                    Reason::Expired,
                    Reason::NotConfirmed,
                    Reason::NotConfirmed
                ],
                "{path:?}"
            );
        }
    }

    /// A saved sign-in that can't be used stays saved, so every copy and
    /// every launch finds it again, whatever else is listed meanwhile: it
    /// is one entry, saved or not. The next saved sign-in has its own.
    #[test]
    fn a_saved_sign_in_that_cannot_be_used_is_one_entry() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("not-a-folder");
        std::fs::write(&file, b"").unwrap();
        let unsaved = file.join("account.endings");
        let saved = dir.path().join("account.endings");
        let [first, second] = [(); 2].map(|()| uuid::Uuid::new_v4().to_string());
        for path in [Some(saved.as_path()), Some(unsaved.as_path()), None] {
            let unusable = |endings: &mut Vec<Ending>, at, failure, record: &str| {
                add(
                    endings,
                    path,
                    Ending::unusable(at, failure, record).unwrap(),
                );
            };
            let [mut copy, mut other] = [(); 2].map(|()| load(path));
            unusable(&mut copy, 1, "device-key-unavailable", &first);
            unusable(&mut other, 2, "device-key-unavailable", &first);
            push(
                &mut copy,
                path,
                3,
                Reason::NotConfirmed,
                Some("storage-busy"),
            );
            // A restart reads the saved list; unsaved, this copy carries on.
            let saved_list = path == Some(saved.as_path());
            let mut restarted = if saved_list { load(path) } else { copy };
            unusable(&mut restarted, 4, "dpop-refused", &first);
            unusable(&mut restarted, 5, "dpop-refused", &second);
            let listed: Vec<_> = restarted
                .iter()
                .map(|ending| (ending.reason, ending.record.as_deref()))
                .collect();
            let expected = [
                (Reason::Unusable, Some(first.as_str())),
                (Reason::NotConfirmed, None),
                (Reason::Unusable, Some(second.as_str())),
            ];
            assert_eq!(listed, expected, "{path:?}");
        }
    }

    /// A copy that couldn't save its entry for a saved sign-in that can't be
    /// used shows it once, after another copy listed it.
    #[test]
    fn an_unsaved_entry_for_a_listed_record_is_shown_once() {
        let record = uuid::Uuid::new_v4().to_string();
        let listed = vec![Ending::unusable(1, "dpop-refused", &record).unwrap()];
        let unsaved = [Ending::unusable(2, "dpop-refused", &record).unwrap()];
        assert_eq!(with_unsaved(listed.clone(), &unsaved), listed);
    }

    #[test]
    fn ignores_a_file_that_is_not_ours() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        std::fs::write(&path, b"{\"token\":\"x\"}").unwrap();
        assert!(load(Some(&path)).is_empty());
        for entry in [
            r#"{"at":"2026-01-01T00:00:00Z","reason":"expired","failure":"Not A Code"}"#,
            r#"{"at":"2026-01-01T00:00:00Z","reason":"unusable","failure":null,"record":"x"}"#,
        ] {
            std::fs::write(&path, format!("[{entry}]")).unwrap();
            assert!(load(Some(&path)).is_empty(), "{entry}");
        }
        assert!(load(None).is_empty());
    }

    /// A newer Buzz on the same profile can save a reason or a field this
    /// version doesn't know. Only that entry is left out of what it shows,
    /// and its saves keep it.
    #[test]
    fn leaves_out_only_the_entries_it_does_not_know() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        let unknown_reason =
            r#"{"at":"2026-01-01T00:00:01Z","reason":"moved-device","failure":null}"#;
        let unknown_field =
            r#"{"at":"2026-01-01T00:00:02Z","reason":"expired","failure":null,"server":"a"}"#;
        for entry in [unknown_reason, unknown_field] {
            std::fs::write(&path, format!("[{entry}]")).unwrap();
            assert!(load(Some(&path)).is_empty(), "{entry}");
        }
        let signed_out = r#"{"at":"2026-01-01T00:00:00Z","reason":"signed-out","failure":null}"#;
        let unconfirmed =
            r#"{"at":"2026-01-01T00:00:03Z","reason":"not-confirmed","failure":"storage-busy"}"#;
        std::fs::write(
            &path,
            format!("[{signed_out},{unknown_reason},{unknown_field},{unconfirmed}]"),
        )
        .unwrap();
        let known = |at: &str, reason, failure: Option<&str>| Ending {
            at: at.into(),
            reason,
            failure: failure.map(Into::into),
            record: None,
        };
        let kept = vec![
            known("2026-01-01T00:00:00Z", Reason::SignedOut, None),
            known(
                "2026-01-01T00:00:03Z",
                Reason::NotConfirmed,
                Some("storage-busy"),
            ),
        ];
        assert_eq!(load(Some(&path)), kept);
        // The next ending this version saves keeps them.
        let mut endings = load(Some(&path));
        push(
            &mut endings,
            Some(&path),
            1_767_225_604,
            Reason::Expired,
            None,
        );
        let mut saved = kept;
        saved.push(known("2026-01-01T00:00:04Z", Reason::Expired, None));
        assert_eq!(endings, saved);
        assert_eq!(load(Some(&path)), saved);
        // And the entries it doesn't know stay saved for the copy that does.
        let raw: Vec<serde_json::Value> =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let expected: Vec<serde_json::Value> =
            [signed_out, unknown_reason, unknown_field, unconfirmed]
                .iter()
                .map(|entry| serde_json::from_str(entry).unwrap())
                .chain([serde_json::to_value(saved.last().unwrap()).unwrap()])
                .collect();
        assert_eq!(raw, expected);
    }

    /// A list that is there but can't be read is never replaced: the entry
    /// is shown until the next save that succeeds, which shows the list as
    /// saved.
    #[cfg(unix)]
    #[test]
    fn a_list_it_cannot_read_is_left_as_it_is() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("account.endings");
        push(&mut Vec::new(), Some(&path), 1, Reason::SignedOut, None);
        let before = std::fs::read(&path).unwrap();
        let mode = |mode| std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode));
        mode(0o000).unwrap();
        // Root reads it anyway; there is nothing to check then.
        if std::fs::read(&path).is_ok() {
            return;
        }
        let mut endings = Vec::new();
        push(&mut endings, Some(&path), 2, Reason::Expired, None);
        let reasons: Vec<_> = endings.iter().map(|ending| ending.reason).collect();
        assert_eq!(reasons, [Reason::Expired]);
        mode(0o600).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
        push(&mut endings, Some(&path), 3, Reason::SignedOut, None);
        let reasons: Vec<_> = endings.iter().map(|ending| ending.reason).collect();
        assert_eq!(reasons, [Reason::SignedOut; 2]);
    }
}
