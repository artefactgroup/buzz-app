//! Recovers the main window after its web content process ends.
//!
//! Agent replies have stalled after WebKit ended the main page's process.
//! Restarting Buzz recovered replies. A hidden main window can relaunch Buzz
//! once per normal launch after the page runs for at least two minutes,
//! provided there are no open terminal sessions.
//! Other terminations reload in place.

use crate::relaunch;
use objc2::MainThreadMarker;
use objc2_app_kit::NSApplication;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use tauri::{Manager, Runtime, WebviewWindow};

/// How long the main page must have run before its end restarts Buzz.
const RESTART_AFTER: Duration = Duration::from_secs(120);

static STARTED: Mutex<Option<Instant>> = Mutex::new(None);
static RECOVERING: AtomicBool = AtomicBool::new(false);

/// The replacement document consumes this before it starts listening.
pub(crate) fn take_recovery() -> bool {
    RECOVERING.swap(false, Ordering::Relaxed)
}

#[derive(Debug, PartialEq, Eq)]
enum Recovery {
    Restart,
    Reload,
}

/// Notes that the main page started loading.
pub(crate) fn started() {
    *STARTED.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
}

/// Handles the end of a webview's web content process.
pub(crate) fn terminated<R: Runtime>(webview: &tauri::Webview<R>) {
    let main = webview.label() == "main";
    let started = *STARTED.lock().unwrap_or_else(PoisonError::into_inner);
    let app = webview.app_handle();
    let recovered = relaunch::is_recovery_launch();
    let launch_window = main.then(|| app.get_webview_window("main")).flatten();
    let pending_show = !recovered && launch_window.as_ref().is_some_and(awaiting_first_show);
    if !pending_show
        && recovery(main, recovered, started, Instant::now()) == Recovery::Restart
        && launch_window
            .as_ref()
            .is_some_and(|window| can_relaunch_hidden(window) && relaunch::request_recovery(app))
    {
        return;
    }
    if main {
        RECOVERING.store(true, Ordering::Relaxed);
    }
    if webview.reload().is_err() {
        if main {
            RECOVERING.store(false, Ordering::Relaxed);
        }
        eprintln!("Could not reload a webview after its web process ended");
    }
    // The terminated welcome document can no longer run its reveal fallback.
    if let Some(window) = launch_window.filter(|_| pending_show) {
        if let Err(error) = window.show() {
            eprintln!("Could not show the Buzz launch window: {error}");
        }
    }
}

fn awaiting_first_show<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    let Some(marker) = MainThreadMarker::new() else {
        return false;
    };
    !NSApplication::sharedApplication(marker).isHidden()
        && !crate::reshow::is_closed()
        && matches!(window.is_visible(), Ok(false))
        && matches!(window.is_minimized(), Ok(false))
}

fn can_relaunch_hidden<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    let Some(marker) = MainThreadMarker::new() else {
        return false;
    };
    let app = NSApplication::sharedApplication(marker);
    // Showing the replacement window can activate Buzz over the current app.
    !app.isActive()
        && matches!(window.is_minimized(), Ok(false))
        && (app.isHidden() || matches!(window.is_visible(), Ok(false)))
}

pub(crate) fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    RECOVERING.store(true, Ordering::Relaxed);
    // The replacement process owns the window state across document reloads.
    tauri::plugin::Builder::new("page-recovery")
        .js_init_script("window.__BUZZ_RECOVERY_LAUNCH__ = true;")
        .build()
}

pub(crate) fn keep_hidden<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    window.hide()?;
    crate::reshow::closed();
    Ok(())
}

fn recovery(main: bool, recovered: bool, started: Option<Instant>, now: Instant) -> Recovery {
    match started {
        Some(started)
            if main && !recovered && now.saturating_duration_since(started) >= RESTART_AFTER =>
        {
            Recovery::Restart
        }
        _ => Recovery::Reload,
    }
}

#[cfg(test)]
mod tests {
    use super::{recovery, Recovery, RESTART_AFTER};
    use std::time::{Duration, Instant};

    #[test]
    fn restarts_after_a_main_page_that_ran_for_a_while_ends() {
        let now = Instant::now();
        let started = now.checked_sub(RESTART_AFTER).unwrap();
        assert_eq!(recovery(true, false, Some(started), now), Recovery::Restart);
        let started = now.checked_sub(Duration::from_secs(9 * 60 * 60)).unwrap();
        assert_eq!(recovery(true, false, Some(started), now), Recovery::Restart);
        assert_eq!(recovery(true, true, Some(started), now), Recovery::Reload);
    }

    #[test]
    fn reloads_a_main_page_that_ended_soon_after_it_started() {
        let now = Instant::now();
        let started = now
            .checked_sub(RESTART_AFTER - Duration::from_secs(1))
            .unwrap();
        assert_eq!(recovery(true, false, Some(started), now), Recovery::Reload);
        assert_eq!(recovery(true, false, None, now), Recovery::Reload);
    }

    #[test]
    fn reloads_other_webviews() {
        let now = Instant::now();
        let started = now.checked_sub(Duration::from_secs(9 * 60 * 60)).unwrap();
        assert_eq!(recovery(false, false, Some(started), now), Recovery::Reload);
    }
}
