use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Channel {
    pub(crate) id: String,
    pub(crate) label: String,
    #[serde(skip_serializing)]
    pub(crate) endpoint: String,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Config {
    pub(crate) channels: Vec<Channel>,
    pub(crate) default: String,
    /// The channels whose ready updates install without a click.
    pub(crate) automatic: Vec<String>,
}

/// Comma-separated channel IDs, read at launch.
pub(crate) const AUTOMATIC_ENV: &str = "BUZZ_AUTOMATIC_APP_UPDATES";
/// The one channel that may install without a click: its builds are prereleases the person
/// chose to test early.
const AUTOMATIC_CHANNEL: &str = "beta";

/// The legacy endpoint names the default channel, so existing release inputs
/// still choose the first feed used by a fresh install.
pub(crate) fn parse(
    raw: Option<&str>,
    endpoint: Option<&str>,
    has_key: bool,
) -> Result<Option<Config>, String> {
    let Some(raw) = raw.filter(|value| !value.trim().is_empty()) else {
        return Ok(None);
    };
    let invalid = "BUZZ_UPDATER_CHANNELS needs unique channel IDs, labels and HTTPS endpoints, including BUZZ_UPDATER_ENDPOINT, plus BUZZ_UPDATER_PUBLIC_KEY";
    let channels: Vec<Channel> = serde_json::from_str(raw).map_err(|_| invalid)?;
    if channels.is_empty() || !has_key {
        return Err(invalid.into());
    }
    for (index, channel) in channels.iter().enumerate() {
        let url = url::Url::parse(&channel.endpoint).map_err(|_| invalid)?;
        if channel.id.is_empty()
            || !channel
                .id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            || channel.label.trim().is_empty()
            || channel.label.trim() != channel.label
            || url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || channels[..index].iter().any(|other| {
                other.id == channel.id
                    || other.label == channel.label
                    || other.endpoint == channel.endpoint
            })
        {
            return Err(invalid.into());
        }
    }
    let default = channels
        .iter()
        .find(|channel| Some(channel.endpoint.as_str()) == endpoint)
        .ok_or(invalid)?
        .id
        .clone();
    Ok(Some(Config {
        channels,
        default,
        automatic: Vec::new(),
    }))
}

impl Config {
    /// Lists the [`AUTOMATIC_CHANNEL`] when `value` names it among configured channels,
    /// separated by commas. Other listed channels stay manual. An unset or empty value, or
    /// one with an item that names no configured channel, lists none.
    pub(crate) fn with_automatic(mut self, value: Option<&str>) -> Self {
        let configured = |id: &str| self.channels.iter().any(|channel| channel.id == id);
        let listed = value
            .filter(|text| !text.is_empty())
            .and_then(|text| {
                text.split(',')
                    .map(|id| configured(id).then_some(id))
                    .collect::<Option<Vec<_>>>()
            })
            .unwrap_or_default();
        self.automatic = listed
            .into_iter()
            .filter(|id| *id == AUTOMATIC_CHANNEL)
            .map(str::to_owned)
            .collect();
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHANNELS: &str = r#"[
        {"id":"stable","label":"Stable","endpoint":"https://updates.example.org/stable.json"},
        {"id":"beta","label":"Beta","endpoint":"https://updates.example.org/beta.json"}
    ]"#;

    #[test]
    fn legacy_builds_keep_their_fixed_feed() {
        for raw in [None, Some(""), Some(" ")] {
            assert!(parse(raw, None, false).unwrap().is_none());
        }
    }

    #[test]
    fn default_follows_the_compiled_feed_and_ipc_exposes_only_ids_and_labels() {
        let config = parse(
            Some(CHANNELS),
            Some("https://updates.example.org/beta.json"),
            true,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            serde_json::to_value(config).unwrap(),
            serde_json::json!({
                "default":"beta",
                "channels":[{"id":"stable","label":"Stable"},{"id":"beta","label":"Beta"}],
                "automatic":[]
            })
        );
    }

    #[test]
    fn only_a_listed_configured_beta_channel_installs_automatically() {
        let config = parse(
            Some(CHANNELS),
            Some("https://updates.example.org/stable.json"),
            true,
        )
        .unwrap()
        .unwrap();
        for (value, automatic) in [
            (Some("beta"), vec!["beta"]),
            (Some("stable,beta"), vec!["beta"]),
            (Some("stable"), vec![]),
            (None, vec![]),
            (Some(""), vec![]),
            (Some("beta,"), vec![]),
            (Some("beta, stable"), vec![]),
            (Some("Beta"), vec![]),
            (Some("beta,nightly"), vec![]),
        ] {
            assert_eq!(
                config.clone().with_automatic(value).automatic,
                automatic,
                "{value:?}"
            );
        }
    }

    #[test]
    fn rejects_unusable_or_ambiguous_distributor_configuration() {
        let endpoint = Some("https://updates.example.org/stable.json");
        assert!(parse(Some(CHANNELS), endpoint, false).is_err());
        assert!(parse(
            Some(CHANNELS),
            Some("https://updates.example.org/other.json"),
            true
        )
        .is_err());
        for raw in ["[]", "{}", "invalid"] {
            assert!(parse(Some(raw), endpoint, true).is_err(), "accepted {raw}");
        }
        for (field, value) in [
            ("id", "stable"),
            ("id", "Beta"),
            ("id", ""),
            ("label", "Stable"),
            ("label", " "),
            ("endpoint", "https://updates.example.org/stable.json"),
            ("endpoint", "http://updates.example.org/beta.json"),
            (
                "endpoint",
                "https://user:password@updates.example.org/beta.json",
            ),
            ("endpoint", "https://updates.example.org/beta.json#fragment"),
        ] {
            let mut data: serde_json::Value = serde_json::from_str(CHANNELS).unwrap();
            data[1][field] = value.into();
            assert!(
                parse(Some(&data.to_string()), endpoint, true).is_err(),
                "accepted {field}={value}"
            );
        }
    }
}
