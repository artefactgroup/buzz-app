//! The native WebKit menu on the main window's relay media, on macOS.
//!
//! - WebKit reports a download started from this menu (Download Video, Audio
//!   or Image) only to the private `_webView:contextMenuDidCreateDownload:`
//!   (`WKNavigationDelegatePrivate.h`, macOS 12). Wry implements only the
//!   public download hooks, so the download has no delegate and WebKit
//!   cancels it. For relay media, Buzz attaches a `WKDownloadDelegate` that
//!   saves to Downloads under the media's `<hash>.<ext>` name, not the
//!   attachment name the player's Download uses; WebKit streams the file
//!   and quarantines it. A response of unknown length, or longer than the
//!   largest video Buzz uploads, is refused. The partial file of a download
//!   that fails, or is still running when Buzz quits, is removed. Each
//!   result is sent to the main window as `media-menu-download`: the saved
//!   file's name, or null if it failed. A `just desktop` build with a pinned
//!   viewer plays media from its dev server's relay broker instead, whose
//!   media URLs on that origin are named the same way.
//! - An image shows its `buzz-media` URL, which only the app serves. WebKit
//!   downloads in its network process, which fails that URL as unsupported.
//!   Buzz leaves a menu download of one (Download Image, or Download Linked
//!   File on a message image) to fail without a delegate, and downloads the
//!   same blob from the loopback listener instead.
//! - `<video>` and `<audio>` play from the tokened loopback listener
//!   (`relay::media_stream`). Copy … Address, Open … in New Window and
//!   Share… would hand that URL, token included, to the clipboard, a window
//!   or another app, so they are removed before the menu opens. So is
//!   Download … when Buzz cannot save it, which WebKit would cancel.
//!
//! Both methods are added to Wry's classes, which every Wry webview shares,
//! Buzz Browser guests included. They act only for the main webview, so the
//! others behave as before. A class that already has either method, as a Wry
//! upgrade might, keeps its own: media menus then keep their URL items, or
//! lose Download … because Buzz cannot save it.

use std::{
    cell::{OnceCell, RefCell},
    collections::HashSet,
    path::{Path, PathBuf},
    ptr::NonNull,
    sync::OnceLock,
};

use block2::{Block, RcBlock};
use objc2::{
    define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyClass, AnyObject, Imp, NSObject, ProtocolObject, Sel},
    sel, DefinedClass, MainThreadOnly, Message,
};
use objc2_app_kit::{NSEvent, NSMenu, NSUserInterfaceItemIdentification};
use objc2_foundation::{
    MainThreadMarker, NSData, NSError, NSHTTPURLResponse, NSObjectProtocol, NSProgressReporting,
    NSString, NSURLRequest, NSURLResponse, NSURL,
};
use objc2_web_kit::{WKDownload, WKDownloadDelegate, WKWebView};
use tauri::Emitter as _;
use url::Url;

/// Items on a `<video>` or `<audio>` menu that hand out its URL. Elsewhere
/// Share… shares an image or the selection, so it stays there.
const MEDIA_LINKS: [&str; 3] = [
    "WKMenuItemIdentifierCopyMediaLink",
    "WKMenuItemIdentifierOpenMediaInNewWindow",
    "WKMenuItemIdentifierShareMenu",
];
const DOWNLOAD_MEDIA: &str = "WKMenuItemIdentifierDownloadMedia";
/// Items only a `<video>` or `<audio>` menu has.
const MEDIA_ITEMS: [&str; 4] = [
    "WKMenuItemIdentifierCopyMediaLink",
    "WKMenuItemIdentifierOpenMediaInNewWindow",
    DOWNLOAD_MEDIA,
    "WKMenuItemIdentifierShowHideMediaControls",
];
/// The largest menu download: the largest video Buzz uploads or spools
/// whole. A relay serving a blob by `Range` declares its total length, which
/// the loopback listener sends as `Content-Length` and streams to, so only
/// this bounds what lands on disk.
const MAX_DOWNLOAD: u64 = crate::relay::WHOLE_VIDEO_MAX;

type DidCreateDownload =
    unsafe extern "C-unwind" fn(&AnyObject, Sel, Option<&WKWebView>, Option<&WKDownload>);
type WillOpenMenu = unsafe extern "C-unwind" fn(&WKWebView, Sel, Option<&NSMenu>, Option<&NSEvent>);

thread_local! {
    static MAIN: OnceCell<Main> = const { OnceCell::new() };
}
/// The `willOpenMenu:withEvent:` Wry's webview class inherits, which Buzz's
/// calls first.
static INHERITED_WILL_OPEN_MENU: OnceLock<Imp> = OnceLock::new();

struct Main {
    webview: Weak<WKWebView>,
    /// Held here because a download holds its delegate weakly. None if menu
    /// downloads cannot be saved.
    downloads: Option<Retained<DownloadDelegate>>,
}

struct Downloads {
    app: tauri::AppHandle,
    directory: PathBuf,
    /// The loopback listener's base URL, from which `<video>` and `<audio>`
    /// load and an image is downloaded.
    stream: Option<String>,
    /// The dev server Buzz loads its pages from, whose relay broker serves
    /// media when a viewer is pinned.
    dev: Option<Url>,
    /// Destinations WebKit has accepted for downloads still running. The
    /// network process creates each file later, so until then only this
    /// shows the name is taken.
    pending: RefCell<HashSet<PathBuf>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "BuzzMediaDownloadDelegate"]
    #[thread_kind = MainThreadOnly]
    #[ivars = Downloads]
    struct DownloadDelegate;

    unsafe impl NSObjectProtocol for DownloadDelegate {}

    unsafe impl WKDownloadDelegate for DownloadDelegate {
        #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
        fn decide_destination(
            &self,
            download: &WKDownload,
            response: &NSURLResponse,
            _suggested_filename: &NSString,
            completion_handler: &Block<dyn Fn(*mut NSURL)>,
        ) {
            let downloads = self.ivars();
            // An error's body is not the media, and a length unknown or over
            // `MAX_DOWNLOAD` could fill the disk. No destination cancels it.
            let path = response
                .downcast_ref::<NSHTTPURLResponse>()
                .filter(|response| {
                    response.statusCode() == 200 && fits(response.expectedContentLength())
                })
                .and_then(|_| self.name(download))
                .and_then(|name| {
                    free_path(&downloads.directory, &name, &downloads.pending.borrow())
                });
            let destination = path.as_deref().and_then(NSURL::from_file_path);
            completion_handler.call((destination
                .as_deref()
                .map_or(std::ptr::null_mut(), |url| (url as *const NSURL).cast_mut()),));
            // WebKit refuses a destination that already exists, and sets the
            // file URL only on one it accepts, before the handler returns.
            if let Some(path) = path.filter(|path| destination_of(download).as_ref() == Some(path))
            {
                downloads.pending.borrow_mut().insert(path);
            }
        }

        #[unsafe(method(downloadDidFinish:))]
        fn did_finish(&self, download: &WKDownload) {
            let name = self.release(download).as_deref().and_then(file_name);
            notify(&self.ivars().app, Some(name.unwrap_or_default()));
        }

        #[unsafe(method(download:didFailWithError:resumeData:))]
        fn did_fail(&self, download: &WKDownload, error: &NSError, _resume_data: Option<&NSData>) {
            // The error's description may hold the tokened URL.
            eprintln!(
                "Could not download media: {} {}",
                error.domain(),
                error.code()
            );
            // Only a destination this delegate handed out is removed.
            if let Some(partial) = self.release(download) {
                remove_partial(&partial);
            }
            notify(&self.ivars().app, None);
        }
    }
);

impl DownloadDelegate {
    /// The Downloads name for `download`, if it is of relay media.
    fn name(&self, download: &WKDownload) -> Option<String> {
        let downloads = self.ivars();
        media_name(
            &source_of(download)?,
            downloads.stream.as_deref(),
            downloads.dev.as_ref(),
        )
    }

    /// Frees `download`'s destination for later downloads, returning it if
    /// this delegate handed it out.
    fn release(&self, download: &WKDownload) -> Option<PathBuf> {
        let path = destination_of(download)?;
        self.ivars()
            .pending
            .borrow_mut()
            .remove(&path)
            .then_some(path)
    }
}

/// The URL `download` loads.
fn source_of(download: &WKDownload) -> Option<String> {
    let request = unsafe { download.originalRequest() }?;
    Some(request.URL()?.absoluteString()?.to_string())
}

fn file_name(path: &Path) -> Option<String> {
    Some(path.file_name()?.to_string_lossy().into_owned())
}

/// Tells the main window a download saved as `name`, or failed. Never its
/// URL, which may hold the listener's token.
fn notify(app: &tauri::AppHandle, name: Option<String>) {
    let _ = app.emit_to("main", "media-menu-download", name);
}

/// Whether a download whose response declared `expected` bytes, or -1
/// (`NSURLResponseUnknownLength`) for none, may be saved. WebKit reads no
/// more than a declared `Content-Length`, and no source Buzz names sends a
/// `Content-Encoding`, so the file cannot outgrow it; nothing is checked as
/// bytes arrive.
pub(crate) fn fits(expected: i64) -> bool {
    u64::try_from(expected).is_ok_and(|length| length <= MAX_DOWNLOAD)
}

/// The destination WebKit accepted for `download`, if any.
fn destination_of(download: &WKDownload) -> Option<PathBuf> {
    download.progress().fileURL()?.to_file_path()
}

/// Removes the partial files of menu downloads still running. WebKit does
/// not fail them when Buzz quits. Call on the main thread as Buzz exits.
pub(crate) fn discard_pending() {
    MAIN.with(|main| {
        if let Some(downloads) = main.get().and_then(|main| main.downloads.as_ref()) {
            discard(&downloads.ivars().pending);
        }
    });
}

/// Removes every `pending` destination, leaving none pending.
fn discard(pending: &RefCell<HashSet<PathBuf>>) {
    for partial in pending.take() {
        remove_partial(&partial);
    }
}

/// Removes what WebKit kept of a download for resuming, which Buzz never
/// offers. A symlink is removed, never followed.
fn remove_partial(path: &Path) {
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!("Could not remove a partial media download: {error}");
        }
    }
}

/// Installs both hooks for the main window's webview. Downloads go to
/// `directory`, if there is one, and their results to `app`'s main window;
/// `stream` is the loopback listener's base URL and `dev` the dev server's,
/// if Buzz loads its pages from one. Call once, on the main thread.
pub(crate) fn install(
    webview: &tauri::webview::PlatformWebview,
    app: tauri::AppHandle,
    directory: Option<PathBuf>,
    stream: Option<String>,
    dev: Option<Url>,
) {
    let Some(marker) = MainThreadMarker::new() else {
        return;
    };
    if MAIN.with(|cell| cell.get().is_some()) {
        return;
    }
    // SAFETY: Wry's macOS webview is a WKWebView.
    let webview = unsafe { &*webview.inner().cast::<WKWebView>() };
    let downloads = match directory {
        Some(directory) if install_download_hook(webview) => {
            let allocated = DownloadDelegate::alloc(marker).set_ivars(Downloads {
                app,
                directory,
                stream,
                dev,
                pending: RefCell::default(),
            });
            let delegate: Retained<DownloadDelegate> = unsafe { msg_send![super(allocated), init] };
            Some(delegate)
        }
        _ => {
            eprintln!("Downloads from the media menu are unavailable");
            None
        }
    };
    let main = Main {
        webview: Weak::from(webview),
        downloads,
    };
    MAIN.with(|cell| cell.set(main)).ok();
    if !install_menu_hook(webview) {
        eprintln!("The media menu could not hide local media links");
    }
}

/// Whether the main webview's menu downloads now reach Buzz.
fn install_download_hook(webview: &WKWebView) -> bool {
    let Some(delegate) = (unsafe { webview.navigationDelegate() }) else {
        return false;
    };
    let hook: DidCreateDownload = context_menu_did_create_download;
    // SAFETY: the hook takes the selector's arguments.
    let added = unsafe {
        add_method(
            class_of(&*delegate),
            sel!(_webView:contextMenuDidCreateDownload:),
            std::mem::transmute::<DidCreateDownload, Imp>(hook),
        )
    };
    if added {
        // WebKit checks which optional methods a delegate has when it is set.
        unsafe { webview.setNavigationDelegate(Some(&delegate)) };
    }
    added
}

/// Whether the main webview's media menus now lose their URL items.
fn install_menu_hook(webview: &WKWebView) -> bool {
    let class = class_of(webview);
    let selector = sel!(willOpenMenu:withEvent:);
    let Some(inherited) = class.instance_method(selector) else {
        return false;
    };
    if INHERITED_WILL_OPEN_MENU
        .set(inherited.implementation())
        .is_err()
    {
        return false;
    }
    let hook: WillOpenMenu = will_open_menu;
    // SAFETY: the hook takes the selector's arguments.
    unsafe {
        add_method(
            class,
            selector,
            std::mem::transmute::<WillOpenMenu, Imp>(hook),
        )
    }
}

/// The class `object` reports, which Key-Value Observing does not replace.
fn class_of<T: Message>(object: &T) -> &'static AnyClass {
    unsafe { msg_send![object, class] }
}

/// Adds `imp` for `selector`, a method taking two objects and returning
/// nothing, unless `class` has its own already.
///
/// # Safety
///
/// `imp` must take the method's arguments.
unsafe fn add_method(class: &AnyClass, selector: Sel, imp: Imp) -> bool {
    let class = (class as *const AnyClass).cast_mut();
    unsafe { objc2::ffi::class_addMethod(class, selector, imp, c"v@:@@".as_ptr()) }.as_bool()
}

/// Runs `f` if `webview` is the main window's.
fn if_main(webview: &WKWebView, f: impl FnOnce(&Main)) {
    MAIN.with(|main| {
        let main = main.get().filter(|main| {
            main.webview
                .load()
                .is_some_and(|main| std::ptr::eq(&*main, webview))
        });
        if let Some(main) = main {
            f(main);
        }
    });
}

unsafe extern "C-unwind" fn context_menu_did_create_download(
    _delegate: &AnyObject,
    _selector: Sel,
    webview: Option<&WKWebView>,
    download: Option<&WKDownload>,
) {
    let (Some(webview), Some(download)) = (webview, download) else {
        return;
    };
    if_main(webview, |main| {
        let Some(delegate) = main.downloads.as_ref() else {
            return;
        };
        let loopback = source_of(download)
            .and_then(|source| loopback_source(&source, delegate.ivars().stream.as_deref()?));
        if let Some(loopback) = loopback {
            // The network process fails this download, which keeps no
            // delegate: it cannot load `buzz-media`. Cancelling it races that
            // failure, and WebKit kills a network process that reports a
            // download the app has dropped. The listener serves the same image.
            let Some(url) = NSURL::URLWithString(&NSString::from_str(&loopback)) else {
                return notify(&delegate.ivars().app, None);
            };
            let delegate = delegate.clone();
            let attach = RcBlock::new(move |download: NonNull<WKDownload>| {
                // SAFETY: WebKit passes the download it started.
                let download = unsafe { download.as_ref() };
                unsafe { download.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
            });
            unsafe {
                webview.startDownloadUsingRequest_completionHandler(
                    &NSURLRequest::requestWithURL(&url),
                    &attach,
                );
            }
        } else if delegate.name(download).is_some() {
            // Any other download keeps no delegate, and WebKit cancels it as
            // before. Without a listener an image's fails, which the delegate
            // reports.
            unsafe { download.setDelegate(Some(ProtocolObject::from_ref(&**delegate))) };
        }
    });
}

unsafe extern "C-unwind" fn will_open_menu(
    webview: &WKWebView,
    selector: Sel,
    menu: Option<&NSMenu>,
    event: Option<&NSEvent>,
) {
    if let Some(inherited) = INHERITED_WILL_OPEN_MENU.get() {
        // SAFETY: the method this one overrides, which takes the same arguments.
        let inherited = unsafe { std::mem::transmute::<Imp, WillOpenMenu>(*inherited) };
        unsafe { inherited(webview, selector, menu, event) };
    }
    if let Some(menu) = menu {
        if_main(webview, |main| {
            hide_media_links(menu, main.downloads.is_some());
        });
    }
}

fn hide_media_links(menu: &NSMenu, saves: bool) {
    let items: Vec<Item> = menu
        .itemArray()
        .iter()
        .map(|item| {
            if item.isSeparatorItem() {
                Item::Separator
            } else {
                Item::Action(item.identifier().map(|identifier| identifier.to_string()))
            }
        })
        .collect();
    for index in hidden_items(&items, saves).into_iter().rev() {
        menu.removeItemAtIndex(index as isize);
    }
}

#[derive(Debug)]
enum Item {
    Separator,
    /// An item and its `WKMenuItemIdentifier…`, if it has one.
    Action(Option<String>),
}

/// The indexes, ascending, to remove from a native context menu: on media,
/// the items that hand out its URL, and Download … unless Buzz `saves` it,
/// then the separators that leaves first, last or doubled.
fn hidden_items(items: &[Item], saves: bool) -> Vec<usize> {
    let is = |names: &[&str], item: &Item| match item {
        Item::Action(Some(identifier)) => names.contains(&identifier.as_str()),
        _ => false,
    };
    if !items.iter().any(|item| is(&MEDIA_ITEMS, item)) {
        return Vec::new();
    }
    let mut hidden = Vec::new();
    let mut after_separator = true;
    let mut trailing = None;
    for (index, item) in items.iter().enumerate() {
        match item {
            _ if is(&MEDIA_LINKS, item) || (!saves && is(&[DOWNLOAD_MEDIA], item)) => {
                hidden.push(index)
            }
            Item::Separator if after_separator => hidden.push(index),
            Item::Separator => {
                after_separator = true;
                trailing = Some(index);
            }
            Item::Action(_) => {
                after_separator = false;
                trailing = None;
            }
        }
    }
    hidden.extend(trailing);
    hidden.sort_unstable();
    hidden
}

/// What the page's `encodeURIComponent` escapes in a `buzz-media` path.
const PAGE_COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// The loopback URL that serves the relay media `source` names, if it is the
/// `buzz-media` URL an image shows: the listener's base URL, `stream`, then
/// the source's path without preview cache directives, as the page builds
/// a `<video>`'s. Reject a loopback URL a URL parser would rewrite (dot
/// segments, `\`, dropped or escaped characters): WebKit would then request
/// a different path from the one checked here.
fn loopback_source(source: &str, stream: &str) -> Option<String> {
    let mut path = source.strip_prefix("buzz-media://localhost/")?.to_owned();
    let target = crate::relay::download_target(source)?;
    // A variant downloads as the original it names, as `download_target`
    // resolves it, in the page's encoding.
    if Url::parse(source)
        .ok()?
        .query_pairs()
        .any(|(key, _)| key == "original")
    {
        path = percent_encoding::utf8_percent_encode(target.as_str(), PAGE_COMPONENT).to_string();
    }
    let loopback = format!("{stream}{path}");
    let mut url = Url::parse(&loopback).ok()?;
    if url.as_str() != loopback {
        return None;
    }
    url.set_query(None);
    Some(url.to_string())
}

/// The Downloads name for a menu download of relay media: the loopback URL
/// a `<video>` or `<audio>` plays or an image is downloaded from, which ends
/// in its `buzz-media` path, the `buzz-media` URL an image shows, or the
/// `dev` server's broker media URL. Any other source has none.
fn media_name(source: &str, stream: Option<&str>, dev: Option<&Url>) -> Option<String> {
    let path = stream
        .and_then(|base| source.strip_prefix(base))
        .map(str::to_owned)
        .or_else(|| dev.and_then(|dev| broker_target(source, dev)));
    let source = match path {
        Some(path) => format!("buzz-media://localhost/{path}"),
        None => source.to_owned(),
    };
    let url = crate::relay::download_target(&source)?;
    Some(crate::relay::download_name("", &url).to_owned())
}

/// The encoded relay URL a media URL of the `dev` server's relay broker,
/// `/api/relay[/<community>]/media?url=<target>`, loads, with an optional
/// no-store directive for a draft preview.
fn broker_target(source: &str, dev: &Url) -> Option<String> {
    let url = Url::parse(source).ok()?;
    let segments: Vec<&str> = url.path_segments()?.collect();
    let mut query = url.query_pairs();
    let (key, target) = query.next()?;
    let cache = query.next();
    (url.origin() == dev.origin()
        && matches!(
            segments[..],
            ["api", "relay", "media"] | ["api", "relay", _, "media"]
        )
        && key == "url"
        && cache.is_none_or(|(key, value)| key == "cache" && value == "no-store")
        && query.next().is_none()
        && url.fragment().is_none())
    .then(|| {
        percent_encoding::utf8_percent_encode(&target, percent_encoding::NON_ALPHANUMERIC)
            .to_string()
    })
}

/// The first of `name`'s numbered names that nothing in `directory` has
/// and no `pending` download will create. WebKit fails a download whose
/// destination exists.
fn free_path(directory: &Path, name: &str, pending: &HashSet<PathBuf>) -> Option<PathBuf> {
    crate::relay::download_names(name)
        .map(|candidate| directory.join(candidate))
        .find(|path| {
            !pending.contains(path)
                && std::fs::symlink_metadata(path)
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `-` is a separator and `` an item without an identifier; other names
    /// drop their `WKMenuItemIdentifier` prefix.
    fn menu(names: &[&str]) -> Vec<Item> {
        names
            .iter()
            .map(|name| match *name {
                "-" => Item::Separator,
                "" => Item::Action(None),
                name => Item::Action(Some(format!("WKMenuItemIdentifier{name}"))),
            })
            .collect()
    }

    #[test]
    fn media_menus_lose_only_the_items_that_hand_out_the_loopback_url() {
        // WebKit's `<video>` menu on macOS 27: Play, Mute, Show Controls, Loop,
        // Full Screen, Picture in Picture, Viewer, then the URL items.
        let video = menu(&[
            "",
            "",
            "ShowHideMediaControls",
            "",
            "ToggleFullScreen",
            "TogglePictureInPicture",
            "ToggleVideoViewer",
            "-",
            "CopyMediaLink",
            "OpenMediaInNewWindow",
            "DownloadMedia",
            "-",
            "ShareMenu",
        ]);
        assert_eq!(hidden_items(&video, true), [8, 9, 11, 12]);
        // Download Video goes when Buzz cannot save it, which WebKit would
        // cancel, and with it the separator it leaves last.
        assert_eq!(hidden_items(&video, false), [7, 8, 9, 10, 11, 12]);
        // Separators left first or doubled go too.
        let media = menu(&[
            "CopyMediaLink",
            "-",
            "DownloadMedia",
            "-",
            "ShareMenu",
            "-",
            "",
        ]);
        assert_eq!(hidden_items(&media, true), [0, 1, 4, 5]);
        assert_eq!(hidden_items(&media, false), [0, 1, 2, 3, 4, 5]);
    }

    #[test]
    fn other_menus_keep_share_and_every_item() {
        let image = menu(&[
            "OpenImageInNewWindow",
            "DownloadImage",
            "CopyImage",
            "-",
            "ShareMenu",
        ]);
        let selection = menu(&["LookUp", "-", "Copy", "-", "ShareMenu"]);
        for saves in [true, false] {
            assert!(hidden_items(&image, saves).is_empty());
            assert!(hidden_items(&selection, saves).is_empty());
        }
    }

    fn encode(url: &str) -> String {
        percent_encoding::utf8_percent_encode(url, percent_encoding::NON_ALPHANUMERIC).to_string()
    }

    fn page_encode(url: &str) -> String {
        percent_encoding::utf8_percent_encode(url, PAGE_COMPONENT).to_string()
    }

    #[test]
    fn menu_downloads_are_named_only_for_relay_media() {
        let base = "http://127.0.0.1:4321/token/";
        let hash = "a".repeat(64);
        let video = encode(&format!("https://relay.test/media/{hash}.mp4"));
        let image = encode(&format!("https://relay.test/media/{hash}.png"));
        let server = Url::parse("http://localhost:1430").unwrap();
        // A dev server changes nothing for these sources.
        for dev in [None, Some(&server)] {
            assert_eq!(
                media_name(&format!("{base}{video}"), Some(base), dev),
                Some(format!("{hash}.mp4"))
            );
            for query in ["", "?channel=c", "?cache=no-store"] {
                assert_eq!(
                    media_name(
                        &format!("buzz-media://localhost/{image}{query}"),
                        Some(base),
                        dev
                    ),
                    Some(format!("{hash}.png"))
                );
            }
            for source in [
                format!("{base}{video}?download"),
                format!("{base}{}", encode("https://relay.test/other.mp4")),
                format!("http://127.0.0.1:4321/other/{video}"),
                format!("https://relay.test/media/{hash}.mp4"),
                "https://example.test/file.zip".to_owned(),
            ] {
                assert_eq!(media_name(&source, Some(base), dev), None, "{source}");
            }
            assert_eq!(media_name(&format!("{base}{video}"), None, dev), None);
        }
    }

    #[test]
    fn only_a_buzz_media_image_source_maps_to_the_loopback_listener() {
        let base = "http://127.0.0.1:4321/token/";
        let hash = "a".repeat(64);
        let image = encode(&format!("https://relay.test/media/{hash}.png"));
        let loopback = loopback_source(&format!("buzz-media://localhost/{image}"), base).unwrap();
        assert_eq!(loopback, format!("{base}{image}"));
        for query in ["?channel=c", "?cache=no-store"] {
            assert_eq!(
                loopback_source(&format!("buzz-media://localhost/{image}{query}"), base),
                Some(format!("{base}{image}")),
            );
        }
        // The restarted download is named as the image's own URL was.
        assert_eq!(
            media_name(&loopback, Some(base), None),
            Some(format!("{hash}.png"))
        );
        // A variant downloads the original it names, as Save image does.
        let emoji = encode(&format!("https://relay.test/media/{hash}.emoji.webp"));
        let original = format!("https://relay.test/media/{hash}.gif");
        let variant = format!(
            "buzz-media://localhost/{emoji}?original={}",
            encode(&original)
        );
        let loopback = loopback_source(&variant, base).unwrap();
        assert_eq!(loopback, format!("{base}{}", page_encode(&original)));
        assert_eq!(
            media_name(&loopback, Some(base), None),
            Some(format!("{hash}.gif"))
        );
        assert_eq!(
            media_name(&variant, Some(base), None),
            Some(format!("{hash}.gif"))
        );
        // The page's own encoding, which leaves `.` as it is.
        let page = format!("https%3A%2F%2Frelay.test%2Fmedia%2F{hash}.png");
        assert_eq!(
            loopback_source(&format!("buzz-media://localhost/{page}"), base),
            Some(format!("{base}{page}"))
        );
        // Every shape of relay media, in either encoding, behind a listener
        // token of any base64url character: the source's path, unchanged.
        let base = "http://127.0.0.1:49152/Zm9v-YmFy_QUJD/";
        for target in [
            format!("https://relay.test/media/{hash}"),
            format!("https://relay.test/media/{hash}.webp"),
            format!("https://relay.test/media/{hash}.thumb.jpg"),
            format!("https://relay.example.org:8443/media/{hash}.jpeg"),
            format!("https://xn--bcher-kva.example.org/media/{hash}.thumb.webp"),
        ] {
            for path in [encode(&target), page_encode(&target)] {
                assert_eq!(
                    loopback_source(&format!("buzz-media://localhost/{path}"), base),
                    Some(format!("{base}{path}")),
                    "{path}"
                );
            }
        }
        for source in [
            // A path WebKit would resolve to another one: `download_target`
            // checks the relay URL with dot segments already removed.
            format!("buzz-media://localhost/../{image}"),
            format!("buzz-media://localhost/%2e%2e/{image}"),
            format!("buzz-media://localhost/.%2E/{image}"),
            format!("buzz-media://localhost/./{image}"),
            format!("buzz-media://localhost/%2E/{image}"),
            format!("buzz-media://localhost/other/../{image}"),
            format!("buzz-media://localhost/../../{page}"),
            // `\` separates segments only in the loopback URL.
            format!("buzz-media://localhost/https:\\\\relay.test\\..\\..\\..\\media\\{hash}.png"),
            // Characters a URL drops or escapes.
            format!("buzz-media://localhost/{image} "),
            format!("buzz-media://localhost/\t{image}"),
            // Another host, a port or credentials.
            format!("buzz-media://example.test/{image}"),
            format!("buzz-media://localhost.example.test/{image}"),
            format!("buzz-media://localhost:4321/{image}"),
            format!("buzz-media://user@localhost/{image}"),
            // A query or fragment.
            format!("buzz-media://localhost/{image}?download"),
            format!("buzz-media://localhost/{image}?cache=reload"),
            format!("buzz-media://localhost/{image}#t=1"),
            // A target that is not relay media.
            format!(
                "buzz-media://localhost/{}",
                encode("https://relay.test/other.png")
            ),
            format!(
                "buzz-media://localhost/{}",
                encode(&format!("https://relay.test/media/{hash}.png?x=1"))
            ),
            format!("buzz-media://localhost/{}", encode("file:///etc/passwd")),
            "buzz-media://localhost/".to_owned(),
            // Another scheme: a loopback download is never restarted.
            format!("{base}{image}"),
            format!("http://buzz-media.localhost/{image}"),
            format!("https://relay.test/media/{hash}.png"),
        ] {
            assert_eq!(loopback_source(&source, base), None, "{source}");
        }
    }

    #[test]
    fn dev_broker_media_is_named_only_on_the_dev_servers_origin() {
        let dev = Url::parse("http://localhost:10175").unwrap();
        let hash = "a".repeat(64);
        let video = encode(&format!("https://relay.test/media/{hash}.mp4"));
        let community = format!(
            "http://localhost:10175/api/relay/{}",
            encode("https://relay.test")
        );
        for source in [
            format!("{community}/media?url={video}"),
            format!("{community}/media?url={video}&cache=no-store"),
            format!("http://localhost:10175/api/relay/media?url={video}"),
        ] {
            assert_eq!(
                media_name(&source, None, Some(&dev)),
                Some(format!("{hash}.mp4")),
                "{source}"
            );
            // Packaged builds have no dev server.
            assert_eq!(media_name(&source, None, None), None, "{source}");
        }
        for source in [
            // Another origin.
            format!("http://localhost:1430/api/relay/media?url={video}"),
            format!("http://127.0.0.1:10175/api/relay/media?url={video}"),
            format!("https://localhost:10175/api/relay/media?url={video}"),
            // No `url`, or more than it.
            format!("{community}/media"),
            format!("{community}/media?target={video}"),
            format!("{community}/media?url={video}&download"),
            format!("{community}/media?url={video}&cache=reload"),
            format!("{community}/media?url={video}#t=1"),
            // Another route.
            format!("{community}/upload?url={video}"),
            format!("http://localhost:10175/media?url={video}"),
            format!("{community}/extra/media?url={video}"),
            // A target that is not relay media.
            format!(
                "{community}/media?url={}",
                encode("https://relay.test/other.mp4")
            ),
            format!(
                "{community}/media?url={}",
                encode(&format!("https://relay.test/media/{hash}.mp4?x=1"))
            ),
            format!("{community}/media?url={}", encode("file:///etc/passwd")),
        ] {
            assert_eq!(media_name(&source, None, Some(&dev)), None, "{source}");
        }
    }

    #[test]
    fn menu_downloads_need_a_known_length_within_the_limit() {
        let limit = i64::try_from(MAX_DOWNLOAD).unwrap();
        for (expected, saves) in [
            (0, true),
            (limit, true),
            // `NSURLResponseUnknownLength`: no `Content-Length`.
            (-1, false),
            (limit + 1, false),
            (i64::MAX, false),
        ] {
            assert_eq!(fits(expected), saves, "{expected}");
        }
    }

    #[test]
    fn menu_downloads_take_the_first_free_numbered_name() {
        let dir = tempfile::tempdir().unwrap();
        let none = HashSet::new();
        assert_eq!(
            free_path(dir.path(), "clip.mp4", &none).unwrap(),
            dir.path().join("clip.mp4")
        );
        std::fs::write(dir.path().join("clip.mp4"), b"").unwrap();
        // A dangling link still occupies its name.
        std::os::unix::fs::symlink(dir.path().join("gone"), dir.path().join("clip (1).mp4"))
            .unwrap();
        assert_eq!(
            free_path(dir.path(), "clip.mp4", &none).unwrap(),
            dir.path().join("clip (2).mp4")
        );
    }

    #[test]
    fn menu_downloads_skip_names_a_running_download_will_create() {
        let dir = tempfile::tempdir().unwrap();
        // Two downloads of one video before the first has created its file.
        let mut pending = HashSet::from([dir.path().join("clip.mp4")]);
        assert_eq!(
            free_path(dir.path(), "clip.mp4", &pending).unwrap(),
            dir.path().join("clip (1).mp4")
        );
        pending.insert(dir.path().join("clip (1).mp4"));
        assert_eq!(
            free_path(dir.path(), "clip.mp4", &pending).unwrap(),
            dir.path().join("clip (2).mp4")
        );
        // A failed download's name is free again once released.
        pending.remove(&dir.path().join("clip.mp4"));
        assert_eq!(
            free_path(dir.path(), "clip.mp4", &pending).unwrap(),
            dir.path().join("clip.mp4")
        );
    }

    #[test]
    fn quitting_removes_only_running_downloads_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("keep.mp4");
        std::fs::write(&target, b"kept").unwrap();
        std::fs::write(dir.path().join("partial.mp4"), b"part").unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join("link.mp4")).unwrap();
        std::fs::write(dir.path().join("saved.mp4"), b"done").unwrap();
        // `uncreated.mp4` was accepted, but the network process has not
        // created it yet.
        let pending = RefCell::new(HashSet::from(
            ["partial.mp4", "link.mp4", "uncreated.mp4"].map(|name| dir.path().join(name)),
        ));
        discard(&pending);
        assert!(pending.borrow().is_empty());
        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        left.sort();
        assert_eq!(left, ["saved.mp4"]);
        assert_eq!(std::fs::read(&target).unwrap(), b"kept");
    }
}
