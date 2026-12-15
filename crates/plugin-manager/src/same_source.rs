//! Applies updates with no review for the plugins a person lists in
//! `BUZZ_AUTOMATIC_PLUGIN_UPDATES` when they come from the source the person installed:
//! the tip of the same named branch, repository and path. The update must keep the installed
//! copy's host access and publisher, the rule signed policies' automatic updates use, and it
//! never brings back a version the person rolled back from. Anything else waits for the
//! person's review, and every install check still runs.
use crate::{
    atomic_write,
    automatic::{keeps_access_and_publisher, Action, Change},
    err,
    imports::{self, Candidate, PreparedImport},
    publisher_for_hash, Catalog, GitSource, InstallSource, Manager, PluginInfo, Registry, Result,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ffi::OsStr,
    fs,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Comma-separated plugin ids, read at launch.
pub const ENV: &str = "BUZZ_AUTOMATIC_PLUGIN_UPDATES";
/// For each listed plugin a person rolled back, the revision they rolled back from, which
/// an update with no review never installs. Written only by Roll back of a listed plugin, in
/// the profile's storage root, which protected workers can't write.
const ROLLED_BACK: &str = "rolled-back-plugins.json";
/// How often each listed plugin's source is read, as often as update checks run.
const INTERVAL: Duration = Duration::from_secs(60 * 60);

/// The plugin ids `value` lists, separated by commas. An unset or empty value, or one with
/// any item that is not a plugin id (spaces and empty items included), lists none.
pub fn listed(value: Option<&OsStr>) -> BTreeSet<String> {
    let Some(text) = value.and_then(OsStr::to_str) else {
        return BTreeSet::new();
    };
    text.split(',')
        .map(|id| crate::valid_id(id).ok().map(|()| id.to_owned()))
        .collect::<Option<_>>()
        .unwrap_or_default()
}

/// Per app run: the listed plugins, one apply at a time, when each was last read, and the
/// plugins whose running work an update would stop.
#[derive(Clone, Default)]
pub(crate) struct Session {
    pub(crate) listed: Arc<BTreeSet<String>>,
    running: Arc<Mutex<()>>,
    checked: Arc<Mutex<HashMap<String, Instant>>>,
    pub(crate) in_use: Arc<Mutex<BTreeSet<String>>>,
}
impl Session {
    pub(crate) fn new(listed: BTreeSet<String>) -> Self {
        Self {
            listed: Arc::new(listed),
            ..Default::default()
        }
    }
}

/// What to do when `plugin` is listed, on, checks for updates and was installed from Git:
/// follow its named branch, or log why it waits for review.
fn eligible<'a>(session: &Session, plugin: &'a PluginInfo) -> Option<Result<&'a GitSource>> {
    let checks = plugin
        .manifest
        .updates
        .as_ref()
        .is_some_and(|updates| plugin.update_checks.unwrap_or(updates.default_enabled));
    if !session.listed.contains(&plugin.manifest.id)
        || plugin.source != "external"
        || !plugin.enabled
        || plugin.error.is_some()
        || !checks
    {
        return None;
    }
    let Some(InstallSource::Git(source)) = &plugin.update_source else {
        return None;
    };
    Some(if source.commit.is_some() {
        // Possibly a pin the person chose: never moved.
        Err("it was installed at a saved commit; reinstall it from its branch without a commit to turn this on".into())
    } else if source.reference.is_empty() {
        Err("it was installed from the repository's default branch; reinstall it from a named branch to turn this on".into())
    } else {
        Ok(source)
    })
}

fn stale(checked: &HashMap<String, Instant>, id: &str) -> bool {
    checked.get(id).is_none_or(|at| at.elapsed() >= INTERVAL)
}

/// Replacing a plugin stops the agent work it runs, so a plugin in use waits, and is read
/// again once it is free.
fn in_use(session: &Session, id: &str) -> bool {
    session
        .in_use
        .lock()
        .map_or(true, |in_use| in_use.contains(id))
}

/// Whether `id` is in use now. If so, its read doesn't count, so it is read again once free.
fn held(session: &Session, id: &str) -> Result<bool> {
    if !in_use(session, id) {
        return Ok(false);
    }
    session.checked.lock().map_err(err)?.remove(id);
    Ok(true)
}

/// Whether `plugin`'s source should be read now: not in the last hour, and not in use.
fn due_now(session: &Session, checked: &HashMap<String, Instant>, plugin: &PluginInfo) -> bool {
    stale(checked, &plugin.manifest.id) && !in_use(session, &plugin.manifest.id)
}

/// Whether a listed plugin is due for a read. Cheap enough to ask on every catalog read.
pub(crate) fn due(session: &Session, catalog: &Catalog) -> bool {
    if session.listed.is_empty() {
        return false;
    }
    let Ok(checked) = session.checked.lock() else {
        return false;
    };
    catalog
        .plugins
        .iter()
        .any(|plugin| eligible(session, plugin).is_some() && due_now(session, &checked, plugin))
}

/// Reads the branch's tip. The caller's network and Git access apply.
pub(crate) fn fetch(manager: &Manager, source: &GitSource) -> Result<PreparedImport> {
    imports::prepare_git_branch(
        &source.repository,
        &source.reference,
        &source.path,
        &manager.repository_access(),
    )
}

type Fetch<'a> = dyn Fn(&Manager, &GitSource) -> Result<PreparedImport> + 'a;

pub(crate) fn apply(manager: &Manager, fetch: &Fetch) -> Result<Vec<Change>> {
    let session = &manager.same_source;
    let Ok(_running) = session.running.try_lock() else {
        return Ok(vec![]);
    };
    if session.listed.is_empty() || manager.external_plugins_paused() {
        return Ok(vec![]);
    }
    let catalog = manager.catalog()?;
    let due = {
        let mut checked = session.checked.lock().map_err(err)?;
        let due = catalog
            .plugins
            .iter()
            .filter_map(|plugin| Some((plugin, eligible(session, plugin)?)))
            .filter(|(plugin, _)| due_now(session, &checked, plugin))
            .collect::<Vec<_>>();
        for (plugin, _) in &due {
            checked.insert(plugin.manifest.id.clone(), Instant::now());
        }
        due
    };
    let mut changes = vec![];
    for (plugin, eligible) in due {
        let id = &plugin.manifest.id;
        // A managed policy's entry decides this plugin's updates instead. While Buzz
        // can't tell whether it has one, nothing applies.
        if manager.managed_names(id) != Some(false) {
            continue;
        }
        match eligible.and_then(|source| apply_one(manager, plugin, source, fetch)) {
            Ok(Some(change)) => changes.push(change),
            Ok(None) => {}
            Err(reason) => eprintln!("Could not update plugin {id} automatically: {reason}"),
        }
    }
    Ok(changes)
}

fn rolled_back(manager: &Manager) -> Result<BTreeMap<String, String>> {
    match fs::read(manager.root.join(ROLLED_BACK)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(err),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(err(error)),
    }
}

fn write_rolled_back(manager: &Manager, marks: &BTreeMap<String, String>) -> Result<()> {
    atomic_write(
        &manager.root.join(ROLLED_BACK),
        &serde_json::to_vec(marks).map_err(err)?,
    )
}

/// Before Roll back of `id` from `revision` saves, under the registry lock. A listed
/// plugin's later updates with no review never install `revision` again.
pub(crate) fn remember_roll_back(manager: &Manager, id: &str, revision: &str) -> Result<()> {
    if !manager.same_source.listed.contains(id) {
        return Ok(());
    }
    let mut marks = rolled_back(manager)
        .map_err(|reason| format!("Could not record the roll back: {reason}"))?;
    marks.insert(id.to_owned(), revision.to_owned());
    write_rolled_back(manager, &marks)
        .map_err(|reason| format!("Could not record the roll back: {reason}"))
}

fn candidate<'a>(
    prepared: &'a PreparedImport,
    source: &GitSource,
    id: &str,
) -> Result<&'a Candidate> {
    prepared
        .preview
        .candidates
        .iter()
        .find(|c| c.path == source.path && c.manifest.id == id)
        .ok_or_else(|| "The repository no longer has this plugin at its installed path".into())
}

/// `None` when the plugin is current or the update must go to the person's review; also
/// when the plugin changed while its source was read.
fn apply_one(
    manager: &Manager,
    installed: &PluginInfo,
    source: &GitSource,
    fetch: &Fetch,
) -> Result<Option<Change>> {
    let id = &installed.manifest.id;
    let prepared = fetch(manager, source)?;
    let tip = prepared
        .preview
        .commit
        .clone()
        .ok_or("The repository read has no commit")?;
    let candidate = candidate(&prepared, source, id)?;
    if candidate.revision == installed.revision {
        return Ok(None);
    }
    if rolled_back(manager)?.get(id) == Some(&candidate.revision) {
        eprintln!(
            "Plugin {id} at commit {tip} is the version you rolled back from; the update waits for review"
        );
        return Ok(None);
    }
    candidate
        .manifest
        .check_buzz_version(manager.buzz_version)?;
    if !keeps_access_and_publisher(candidate, installed) {
        eprintln!(
            "Plugin {id} at commit {tip} changes its host access or publisher; the update waits for review"
        );
        return Ok(None);
    }
    // A read can take a minute. Under the registry lock, recheck that the plugin is as it
    // was, with the same publisher, that nothing else now decides its updates, and that no
    // agent work started using it.
    let check = |registry: &Registry| -> Result<Option<bool>> {
        if manager.managed_names(id) != Some(false) {
            return Ok(None);
        }
        if held(&manager.same_source, id)? {
            return Ok(None);
        }
        let Some(current) = registry.installed.get(id) else {
            return Ok(None);
        };
        let checks = current
            .manifest
            .updates
            .as_ref()
            .is_some_and(|updates| current.update_checks.unwrap_or(updates.default_enabled));
        let publisher = current
            .current_signature
            .as_ref()
            .map(|signature| publisher_for_hash(&current.current, signature))
            .transpose()?;
        Ok((current.current == installed.revision
            && current.current_source == installed.update_source
            && publisher == installed.publisher
            && current.enabled
            && checks)
            .then_some(false))
    };
    // The plugin moved on from the version it was rolled back from.
    let forget_roll_back = || {
        let cleared = rolled_back(manager).and_then(|mut marks| match marks.remove(id) {
            Some(_) => write_rolled_back(manager, &marks),
            None => Ok(()),
        });
        if let Err(reason) = cleared {
            eprintln!("Could not clear the roll back of plugin {id}: {reason}");
        }
        Ok(())
    };
    // The install retires the plugin's credential requests before its locked check, so
    // work that started during the read must hold it here first.
    if held(&manager.same_source, id)? {
        return Ok(None);
    }
    if !prepared.install_if(manager, &source.path, check, forget_roll_back)? {
        return Ok(None);
    }
    eprintln!(
        "Updated plugin {id} automatically from {} {} {}: revision {} to commit {tip} (revision {})",
        source.repository, source.reference, source.path, installed.revision, candidate.revision
    );
    Ok(Some(Change {
        id: id.clone(),
        name: candidate.manifest.name.clone(),
        revision: candidate.revision.clone(),
        action: Action::Updated,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imports::partial::{plain, Hosted};
    use std::cell::Cell;

    const ID: &str = "example.one";
    const UPDATES: &str = r#","updates":{"defaultEnabled":true}"#;

    fn files(version: &str, extra: &str) -> Vec<(String, String)> {
        vec![
            (
                "plugins/one/manifest.json".into(),
                format!(r#"{{"id":"{ID}","name":"Example one","apiVersion":1{extra}}}"#),
            ),
            (
                "plugins/one/plugin.js".into(),
                format!("export function apply() {{}} // {version}"),
            ),
        ]
    }

    struct Fixture {
        home: tempfile::TempDir,
        hosted: Hosted,
        listed: BTreeSet<String>,
        reads: Cell<usize>,
    }
    impl Fixture {
        /// A listed plugin at version 1, installed through review from `main`.
        fn new() -> Self {
            let mut hosted = Hosted::new("sha1");
            hosted.commit("main", &files("1", UPDATES));
            let fixture = Self {
                home: tempfile::tempdir().unwrap(),
                hosted,
                listed: BTreeSet::from([ID.to_owned()]),
                reads: Cell::new(0),
            };
            fixture.install("main");
            fixture
        }
        fn open(&self, listed: BTreeSet<String>) -> Manager {
            let mut manager =
                Manager::open(Some(self.home.path().to_path_buf()), "default", false).unwrap();
            manager.same_source = Session::new(listed);
            manager
        }
        fn manager(&self) -> Manager {
            self.open(self.listed.clone())
        }
        /// A reviewed install of `reference`'s tip.
        fn install(&self, reference: &str) {
            let prepared =
                imports::prepare_local_git(&self.hosted.url(), reference, "plugins/one", false)
                    .unwrap();
            self.install_prepared(prepared);
        }
        /// Installs `reference`'s tip with its commit saved, as a pinned import or an agent
        /// request does.
        fn install_pinned(&self, reference: &str) {
            let tip = &self.hosted.heads[reference];
            let prepared =
                imports::prepare_local_git_at(&self.hosted.url(), reference, "plugins/one", tip)
                    .unwrap();
            self.install_prepared(prepared);
        }
        fn install_prepared(&self, prepared: PreparedImport) {
            let manager = self.manager();
            prepared
                .install(&manager, &prepared.preview.token, "plugins/one")
                .unwrap();
            if !info(&manager).enabled {
                manager.change("enable", ID).unwrap();
            }
        }
        /// Runs one apply in a new app run, so each listed plugin is due.
        fn apply(&self) -> Vec<Change> {
            self.apply_in(&self.manager(), &|_| {})
        }
        /// Runs one apply in `manager`'s app run; `during` runs while the source is read.
        fn apply_in(&self, manager: &Manager, during: &dyn Fn(&Manager)) -> Vec<Change> {
            let fetch = |manager: &Manager, source: &GitSource| {
                self.reads.set(self.reads.get() + 1);
                during(manager);
                imports::prepare_local_git(
                    &source.repository,
                    &source.reference,
                    &source.path,
                    true,
                )
            };
            apply(manager, &fetch).unwrap()
        }
        fn code(&self) -> String {
            let manager = self.manager();
            manager.module(ID, &info(&manager).revision).unwrap()
        }
        /// Points `reference` at `commit`, as a force push or a new tag does.
        fn point(&mut self, reference: &str, commit: &str) {
            plain(&self.hosted.path(), &["update-ref", reference, commit], b"");
        }
    }
    fn info(manager: &Manager) -> PluginInfo {
        manager
            .catalog()
            .unwrap()
            .plugins
            .into_iter()
            .find(|p| p.manifest.id == ID)
            .unwrap()
    }

    #[test]
    fn the_value_lists_valid_ids_or_nothing() {
        let parse = |value: &str| listed(Some(OsStr::new(value)));
        assert_eq!(
            parse("example.one,example-two"),
            BTreeSet::from(["example.one".into(), "example-two".into()])
        );
        assert!(listed(None).is_empty());
        for value in [
            "",
            ",",
            "example.one,",
            "example.one, example.two",
            " example.one",
            "Example.One",
            "*",
            "example.one;example.two",
        ] {
            assert!(parse(value).is_empty(), "{value:?}");
        }
    }

    #[test]
    fn follows_the_branch_tip_even_after_a_force_push() {
        let mut fixture = Fixture::new();
        let first = fixture.hosted.heads["main"].clone();
        fixture.hosted.commit("main", &files("2", UPDATES));
        let changes = fixture.apply();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].action, Action::Updated);
        assert!(fixture.code().contains("// 2"));
        let updated = info(&fixture.manager());
        assert!(updated.enabled);
        assert!(matches!(
            updated.update_source,
            Some(InstallSource::Git(GitSource { commit: None, .. }))
        ));
        // Whoever can write the branch moves the plugin, also by rewriting its history.
        fixture.point("refs/heads/main", &first);
        fixture.hosted.heads.insert("main".into(), first);
        fixture.hosted.commit("main", &files("3", UPDATES));
        assert_eq!(fixture.apply().len(), 1);
        assert!(fixture.code().contains("// 3"));
    }

    #[test]
    fn a_plugin_running_agent_work_updates_once_the_work_ends() {
        let mut fixture = Fixture::new();
        fixture.hosted.commit("main", &files("2", UPDATES));
        let mut manager = fixture.manager();
        let retired = Arc::new(Mutex::new(0));
        let count = retired.clone();
        manager.on_retire(move |_| *count.lock().unwrap() += 1);
        let busy = || BTreeSet::from([ID.to_owned()]);
        manager.hold_same_source_updates(busy());
        assert!(!manager.same_source_updates_due(&manager.catalog().unwrap()));
        assert!(fixture.apply_in(&manager, &|_| {}).is_empty());
        assert_eq!(fixture.reads.get(), 0);
        // Work that starts while the source is read holds the update too.
        manager.hold_same_source_updates(BTreeSet::new());
        let start = |manager: &Manager| manager.hold_same_source_updates(busy());
        assert!(fixture.apply_in(&manager, &start).is_empty());
        assert!(fixture.code().contains("// 1"));
        // Nothing reached the plugin's credential requests either.
        assert_eq!(*retired.lock().unwrap(), 0);
        // Neither wait used up the hourly read.
        manager.hold_same_source_updates(BTreeSet::new());
        assert_eq!(fixture.apply_in(&manager, &|_| {}).len(), 1);
        assert!(fixture.code().contains("// 2"));
    }

    #[test]
    fn added_access_waits_for_review() {
        let mut fixture = Fixture::new();
        let wider = format!(r#"{UPDATES},"host":{{"files":true}}"#);
        fixture.hosted.commit("main", &files("2", &wider));
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));
    }

    #[test]
    fn a_roll_back_holds_until_the_branch_has_another_version() {
        let mut fixture = Fixture::new();
        fixture.hosted.commit("main", &files("2", UPDATES));
        assert_eq!(fixture.apply().len(), 1);
        fixture.manager().change("rollback", ID).unwrap();
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));
        // A new version clears the mark, so version 2 can come back later.
        fixture.hosted.commit("main", &files("3", UPDATES));
        assert_eq!(fixture.apply().len(), 1);
        fixture.hosted.commit("main", &files("2", UPDATES));
        assert_eq!(fixture.apply().len(), 1);
        assert!(fixture.code().contains("// 2"));
        // A Roll back in a Buzz that doesn't list the plugin, such as an older one, isn't
        // remembered.
        fixture
            .open(BTreeSet::new())
            .change("rollback", ID)
            .unwrap();
        assert!(fixture.code().contains("// 3"));
        assert_eq!(fixture.apply().len(), 1);
        assert!(fixture.code().contains("// 2"));
    }

    #[test]
    fn an_install_at_a_saved_commit_never_moves() {
        let mut fixture = Fixture::new();
        fixture.install_pinned("main");
        assert!(matches!(
            info(&fixture.manager()).update_source,
            Some(InstallSource::Git(GitSource {
                commit: Some(_),
                ..
            }))
        ));
        fixture.hosted.commit("main", &files("2", UPDATES));
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));
        assert_eq!(fixture.reads.get(), 0, "a saved commit is never read");
    }

    #[test]
    fn only_a_named_branch_that_no_tag_shares_is_followed() {
        // The repository's default branch.
        let mut fixture = Fixture::new();
        fixture.install("");
        fixture.hosted.commit("main", &files("2", UPDATES));
        assert!(fixture.apply().is_empty());
        assert_eq!(fixture.reads.get(), 0, "the default branch is never read");
        assert!(fixture.code().contains("// 1"));

        // A tag, moved to a new version.
        let mut fixture = Fixture::new();
        let first = fixture.hosted.heads["main"].clone();
        fixture.point("refs/tags/stable", &first);
        fixture.install("stable");
        let second = fixture.hosted.commit("main", &files("2", UPDATES));
        fixture.point("refs/tags/stable", &second);
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));

        // A branch that a tag shares its name with.
        let mut fixture = Fixture::new();
        let first = fixture.hosted.heads["main"].clone();
        fixture.point("refs/tags/main", &first);
        fixture.hosted.commit("main", &files("2", UPDATES));
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));
    }

    #[test]
    fn only_listed_plugins_that_are_on_and_check_for_updates_follow() {
        let mut fixture = Fixture::new();
        fixture.hosted.commit("main", &files("2", UPDATES));
        let manager = fixture.manager();
        manager.change("disable", ID).unwrap();
        assert!(fixture.apply().is_empty());
        manager.change("enable", ID).unwrap();
        manager.change("disable-update-checks", ID).unwrap();
        assert!(fixture.apply().is_empty());
        manager.change("enable-update-checks", ID).unwrap();
        fixture.listed = BTreeSet::new();
        assert!(fixture.apply().is_empty());
        assert!(fixture.code().contains("// 1"));
        assert_eq!(fixture.reads.get(), 0);
    }

    #[test]
    fn storing_a_policy_never_creates_a_profile() {
        let home = tempfile::tempdir().unwrap();
        for listed in [BTreeSet::new(), BTreeSet::from([ID.to_owned()])] {
            let mut manager =
                Manager::open(Some(home.path().to_path_buf()), "default", false).unwrap();
            manager.same_source = Session::new(listed);
            manager
                .store_packaged_policy(br#"{"version":1,"source":"Example","plugins":[]}"#, None)
                .unwrap();
            assert!(!manager.storage_root().exists());
        }
    }

    #[test]
    fn a_read_is_due_once_per_interval_and_never_while_paused() {
        let fixture = Fixture::new();
        let manager = fixture.manager();
        let catalog = manager.catalog().unwrap();
        assert!(manager.same_source_updates_due(&catalog));
        let fetch = |_: &Manager, source: &GitSource| {
            imports::prepare_local_git(&source.repository, &source.reference, &source.path, true)
        };
        apply(&manager, &fetch).unwrap();
        assert!(!manager.same_source_updates_due(&catalog));

        let mut paused =
            Manager::open(Some(fixture.home.path().to_path_buf()), "default", true).unwrap();
        paused.same_source = Session::new(fixture.listed.clone());
        assert!(!paused.same_source_updates_due(&catalog));
        let refuse = |_: &Manager, _: &GitSource| -> Result<PreparedImport> {
            panic!("a paused run reads nothing")
        };
        assert!(apply(&paused, &refuse).unwrap().is_empty());
    }
}
