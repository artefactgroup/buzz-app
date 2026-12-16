use crate::update_channel_config::{parse, Config, AUTOMATIC_ENV};
use std::time::Duration;
use tauri::{Manager, State};
use tauri_plugin_updater::UpdaterExt;

pub(crate) fn compiled_config() -> Option<Config> {
    if tauri::is_dev() || !cfg!(buzz_updater_enabled) {
        return None;
    }
    let config = parse(
        option_env!("BUZZ_UPDATER_CHANNELS"),
        option_env!("BUZZ_UPDATER_ENDPOINT"),
        option_env!("BUZZ_UPDATER_PUBLIC_KEY").is_some_and(|key| !key.trim().is_empty()),
    )
    .expect("Invalid compiled update channel configuration")?;
    let automatic = std::env::var(AUTOMATIC_ENV).ok();
    Some(config.with_automatic(automatic.as_deref()))
}

#[tauri::command]
pub(crate) fn update_channels(config: State<'_, Option<Config>>) -> Option<Config> {
    config.inner().clone()
}

/// Only compiled feed IDs cross IPC. Download, signature verification and
/// installation remain owned by the updater plugin's resource handles.
#[tauri::command]
pub(crate) async fn update_channel_check<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    config: State<'_, Option<Config>>,
    channel: String,
    allow_older: Option<bool>,
) -> Result<Option<serde_json::Value>, String> {
    let config = config
        .inner()
        .as_ref()
        .ok_or("Update channels are not available in this build")?;
    let channel = config
        .channels
        .iter()
        .find(|entry| entry.id == channel)
        .ok_or("Unsupported update channel")?;
    let updater = webview
        .updater_builder()
        .endpoints(vec![
            url::Url::parse(&channel.endpoint).map_err(|e| e.to_string())?
        ])
        .map_err(|e| e.to_string())?
        .version_comparator(move |current, remote| {
            remote.version > current || (allow_older == Some(true) && remote.version < current)
        })
        .header("Cache-Control", "no-cache")
        .map_err(|e| e.to_string())?
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let current = &webview.package_info().version;
    let version = update
        .version
        .parse()
        .map_err(|_| "Updater returned an invalid version")?;
    let is_older = current.cmp(&version).is_gt();
    // Release numbers do not establish which data the source can read. The
    // selected feed must confirm this before an older build gets a handle.
    if is_older
        && update
            .raw_json
            .get("preservesCalendarTimerHistory")
            .and_then(serde_json::Value::as_bool)
            != Some(true)
    {
        return Ok(Some(serde_json::json!({
            "blocked": true,
            "version": update.version,
        })));
    }
    let mut metadata = serde_json::json!({
        "currentVersion": update.current_version,
        "version": update.version,
        "isOlder": is_older,
        "body": update.body,
        "rawJson": update.raw_json,
    });
    metadata["rid"] = webview.resources_table().add(update).into();
    Ok(Some(metadata))
}

#[cfg(test)]
#[path = "update_channels_tests.rs"]
mod tests;
