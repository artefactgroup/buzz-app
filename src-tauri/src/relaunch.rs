//! Restarts Buzz after an update, sign-out, or WebKit recovery, and opens
//! the copy that was just moved into `/Applications`.
//!
//! Tauri's restart opens the next instance while this one is still exiting. The
//! macOS Dock then shows that instance in a tile of its own beside the pinned
//! one, which stays in its recent apps once it quits: another Buzz icon for
//! every restart. On macOS the next instance therefore opens only after this
//! process has exited. A move to `/Applications` waits the same way, then
//! detaches the disk image the moved copy ran from.

/// Exits through the usual teardown, then opens Buzz again.
pub(crate) fn request<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(target_os = "macos")]
    if macos::bundle().is_some() {
        macos::request(app, macos::Launch::Normal);
        return;
    }
    app.request_restart();
}

#[cfg(target_os = "macos")]
pub(crate) use macos::{is_recovery_launch, on_exit, open_after_exit, request_recovery};

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::OsStr;
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::{Mutex, OnceLock, PoisonError};
    use tauri::Manager;

    const RECOVERY_ARG: &str = "--buzz-webkit-recovery=hidden";

    #[derive(Clone, Copy)]
    pub(super) enum Launch {
        Normal,
        Recovery,
    }

    static PENDING: Mutex<Option<Launch>> = Mutex::new(None);

    pub(crate) fn is_recovery_launch() -> bool {
        static RECOVERY: OnceLock<bool> = OnceLock::new();
        *RECOVERY.get_or_init(|| std::env::args_os().skip(1).any(|arg| arg == RECOVERY_ARG))
    }

    pub(super) fn request<R: tauri::Runtime>(app: &tauri::AppHandle<R>, launch: Launch) {
        PENDING
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(launch);
        app.exit(0);
    }

    pub(crate) fn request_recovery<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
        // Only LaunchServices can open the replacement bundle in the background.
        if bundle().is_none()
            || !app
                .state::<crate::terminal::Terminals>()
                .stop_admission_if_idle()
        {
            return false;
        }
        request(app, Launch::Recovery);
        true
    }

    const OPEN: &str = "/usr/bin/open";
    const HDIUTIL: &str = "/usr/bin/hdiutil";

    /// The app bundle this process was started from, as Tauri's restart uses it.
    pub(super) fn bundle() -> Option<PathBuf> {
        if !crate::dock::bundled() {
            return None;
        }
        let executable = tauri::utils::platform::current_exe().ok()?;
        executable.ancestors().nth(3).map(Path::to_path_buf)
    }

    /// After teardown, hands the relaunch to a process that outlives this one.
    pub(crate) fn on_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
        let Some(launch) = PENDING
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        else {
            return;
        };
        let mut env = app.env();
        // An update or sign-out is a normal launch with its own recovery budget.
        env.args_os.retain(|arg| arg != RECOVERY_ARG);
        let spawned = bundle()
            .ok_or_else(|| "Buzz is not running from an app bundle".to_string())
            .and_then(|bundle| {
                relauncher(
                    Path::new(OPEN),
                    Path::new(HDIUTIL),
                    std::process::id(),
                    &bundle,
                    launch,
                    env.args_os.iter().skip(1).map(|arg| arg.as_os_str()),
                    None,
                )
                .spawn()
                .map_err(|error| error.to_string())
            });
        if let Err(error) = spawned {
            eprintln!("Could not relaunch Buzz after it exits: {error}");
            if matches!(launch, Launch::Normal) {
                tauri::process::restart(&env);
            }
        }
    }

    /// Once this process has exited, opens `bundle` as a new instance, then
    /// detaches the disk image mounted at `detach_mount`, if one is given.
    pub(crate) fn open_after_exit(
        bundle: &Path,
        detach_mount: Option<&Path>,
    ) -> std::io::Result<()> {
        relauncher(
            Path::new(OPEN),
            Path::new(HDIUTIL),
            std::process::id(),
            bundle,
            Launch::Normal,
            std::iter::empty(),
            detach_mount,
        )
        .spawn()?;
        Ok(())
    }

    /// Waits for `pid` to exit, then runs `open -n <bundle> --args <args>`,
    /// detached from this process's stdio and process group. With a
    /// `detach_mount` it runs `hdiutil detach <detach_mount>` a second after
    /// `open` returns, whatever `open` returned.
    ///
    /// Every path is a positional argument of the script, never part of its
    /// text, so no name can be read as shell syntax.
    fn relauncher<'a>(
        open: &Path,
        hdiutil: &Path,
        pid: u32,
        bundle: &Path,
        launch: Launch,
        args: impl IntoIterator<Item = &'a OsStr>,
        detach_mount: Option<&Path>,
    ) -> Command {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(
                r#"pid=$1; hdiutil=$2; mount=$3; shift 3
while /bin/kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.1; done
[ -n "$mount" ] || exec "$@"
"$@"
/bin/sleep 1
exec "$hdiutil" detach "$mount""#,
            )
            .arg("sh")
            .arg(pid.to_string())
            .arg(hdiutil)
            .arg(detach_mount.unwrap_or(Path::new("")))
            .arg(open)
            .arg("-n");
        if matches!(launch, Launch::Recovery) {
            // Keep the replacement hidden and leave the active app in front.
            command.args(["-g", "-j"]);
        }
        command.arg(bundle).arg("--args").args(args);
        if matches!(launch, Launch::Recovery) {
            command.arg(RECOVERY_ARG);
        }
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        command
    }

    #[cfg(test)]
    mod tests {
        use super::{relauncher, Launch};
        use std::ffi::OsString;
        use std::path::Path;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        /// Runs the relauncher against a process that exits only once the
        /// relauncher is waiting for it. Returns what the stand-ins for `open`
        /// and `hdiutil` recorded, in the order they ran: whether the old
        /// process was still running, the stand-in's name, and each argument
        /// it was given, one per line.
        fn relaunch(bundle: &str, launch: Launch, detach_mount: Option<&str>) -> String {
            let dir = tempfile::tempdir().unwrap();
            let record = dir.path().join("record");
            let tool = |name: &str| {
                let path = dir.path().join(name);
                std::fs::write(
                    &path,
                    format!(
                        "#!/bin/sh\nif /bin/kill -0 \"$OLD\" 2>/dev/null; then s=running; else s=exited; fi\nprintf '%s\\n' \"$s\" \"${{0##*/}}\" \"$@\" >> '{}'\n",
                        record.display()
                    ),
                )
                .unwrap();
                std::fs::set_permissions(
                    &path,
                    std::os::unix::fs::PermissionsExt::from_mode(0o755),
                )
                .unwrap();
                path
            };
            let (open, hdiutil) = (tool("open"), tool("hdiutil"));
            let mut old = Command::new("/bin/sleep")
                .arg("30")
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            let args = [OsString::from("--flag"), OsString::from("two words")];

            let mut command = relauncher(
                &open,
                &hdiutil,
                old.id(),
                bundle.as_ref(),
                launch,
                args.iter().map(OsString::as_os_str),
                detach_mount.map(Path::new),
            );
            let mut waiter = command.env("OLD", old.id().to_string()).spawn().unwrap();
            // Exit the old process only once the relauncher is polling it (its
            // `sleep` child is running) or has already finished without waiting.
            let deadline = Instant::now() + Duration::from_secs(10);
            let waiter_pid = waiter.id().to_string();
            let polling = || {
                Command::new("/usr/bin/pgrep")
                    .args(["-P", &waiter_pid, "sleep"])
                    .stdout(Stdio::null())
                    .status()
                    .unwrap()
                    .success()
            };
            while !polling() && waiter.try_wait().unwrap().is_none() {
                assert!(Instant::now() < deadline, "relauncher never polled");
                std::thread::sleep(Duration::from_millis(20));
            }

            old.kill().unwrap();
            old.wait().unwrap();
            while waiter.try_wait().unwrap().is_none() {
                assert!(Instant::now() < deadline, "relauncher never ran");
                std::thread::sleep(Duration::from_millis(20));
            }
            std::fs::read_to_string(&record).unwrap()
        }

        #[test]
        fn opens_the_bundle_only_after_the_process_has_exited() {
            assert_eq!(
                relaunch("/Applications/Buzz.app", Launch::Normal, None),
                "exited\nopen\n-n\n/Applications/Buzz.app\n--args\n--flag\ntwo words\n"
            );
        }

        #[test]
        fn recovery_opens_the_bundle_hidden_with_its_recovery_marker() {
            assert_eq!(
                relaunch("/Applications/Buzz.app", Launch::Recovery, None),
                "exited\nopen\n-n\n-g\n-j\n/Applications/Buzz.app\n--args\n--flag\ntwo words\n--buzz-webkit-recovery=hidden\n"
            );
        }

        #[test]
        fn detaches_the_disk_image_only_after_opening_the_bundle() {
            // A quote in the bundle name and a space in the mount point, as a
            // second mounted image gets: each still arrives as one argument.
            assert_eq!(
                relaunch(
                    "/Applications/Buzz's.app",
                    Launch::Normal,
                    Some("/Volumes/Buzz 1")
                ),
                "exited\nopen\n-n\n/Applications/Buzz's.app\n--args\n--flag\ntwo words\n\
                 exited\nhdiutil\ndetach\n/Volumes/Buzz 1\n"
            );
        }
    }
}
