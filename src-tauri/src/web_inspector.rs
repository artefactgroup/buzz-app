#[tauri::command]
pub(crate) async fn web_inspector<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    enabled: Option<bool>,
) -> Result<Option<bool>, String> {
    if webview.label() != "main" {
        return Err("Web Inspector is available only for the main window".into());
    }

    #[cfg(not(target_os = "macos"))]
    let inspectable = None;
    #[cfg(target_os = "macos")]
    let inspectable = {
        use objc2::{runtime::NSObject, sel};
        use objc2_foundation::NSObjectProtocol;
        use objc2_web_kit::WKWebView;
        use tauri::Manager;

        // The macOS main window config disables Wry's default devtools.
        // Tauri dev can use an optimized profile, and debug bundles use the
        // same custom protocol as release bundles.
        let development = tauri::is_dev() || cfg!(debug_assertions);
        let version = &webview.app_handle().package_info().version;
        let beta = version
            .pre
            .as_str()
            .strip_prefix("beta.")
            .is_some_and(|number| {
                !number.is_empty()
                    && !number.starts_with('0')
                    && number.bytes().all(|b| b.is_ascii_digit())
            });
        if development || beta {
            let (send, receive) = tokio::sync::oneshot::channel();
            webview
                .with_webview(move |platform| {
                    // SAFETY: Wry supplies a WKWebView on the UI thread. Check for the
                    // macOS 13.3 API because Buzz also runs on earlier versions.
                    let view = unsafe { &*platform.inner().cast::<WKWebView>() };
                    let value =
                        NSObject::respondsToSelector(view, sel!(setInspectable:)).then(|| unsafe {
                            if let Some(enabled) = enabled {
                                view.setInspectable(enabled);
                            }
                            view.isInspectable()
                        });
                    let _ = send.send(value);
                })
                .map_err(|error| error.to_string())?;
            receive.await.map_err(|error| error.to_string())?
        } else {
            None
        }
    };
    if enabled.is_some() && inspectable.is_none() {
        return Err("Web Inspector is unavailable in this build".into());
    }
    Ok(inspectable)
}
