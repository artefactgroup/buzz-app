//! NIP-FA issuance and local JWT misuse checks; the relay verifies JWT signatures.
use super::{
    config::canonical_relay,
    protocol::{self, expiry, now, numeric_date, Failure, CLOCK_SKEW_SECS},
    FederatedIdentity, Status,
};
use crate::identity::{EventTemplate, IdentityHost};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Weak,
};
use tokio::sync::{Mutex, OnceCell};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

pub(crate) const HEADER: &str = "Nostr-Federated-Identity";
const ACQUISITION_RETRY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(2);

fn transient_acquisition_failure(code: &str) -> bool {
    matches!(
        code,
        "clock-unavailable"
            | "device-key-signing-unavailable"
            | "identity-unavailable"
            | "network-unavailable"
            | "network-timeout"
    )
}

fn admission_retired(mutation: bool) -> &'static str {
    if mutation {
        "Write result could not be confirmed; it may have completed. Inspect the existing operation before retrying."
    } else {
        "Federated authorization changed"
    }
}

/// How long before expiry an assertion is refreshed and its socket renewed:
/// 15 seconds, but at most half its lifetime, so a short-lived assertion
/// still leaves a socket time to admit.
fn refresh_margin(lifetime: std::time::Duration) -> std::time::Duration {
    (lifetime / 2).min(std::time::Duration::from_secs(15))
}

/// The shared client lifetime rule: a fresh token's local deadline is the
/// earlier of its issued lifetime (`exp − iat`) counted from `request_start`,
/// sampled before the attempt that returned it was sent, and its remaining wall-clock
/// life at receipt. Time in flight thus counts against the token whichever
/// way this clock is off. Only a fresh mint sets a deadline; a cached token
/// keeps the one it was minted with.
pub(super) fn token_deadline(
    request_start: Instant,
    minted: u64,
    expires_at: u64,
    wall_now: std::time::SystemTime,
    monotonic_now: Instant,
) -> Option<(Instant, std::time::Duration)> {
    let (received, _) = monotonic_expiry(expires_at, wall_now, monotonic_now)?;
    let issued = request_start.checked_add(std::time::Duration::from_secs(
        expires_at.checked_sub(minted)?,
    ))?;
    let deadline = received.min(issued);
    Some((deadline, deadline.saturating_duration_since(monotonic_now)))
}

pub(super) fn monotonic_expiry(
    expires_at: u64,
    wall_now: std::time::SystemTime,
    monotonic_now: Instant,
) -> Option<(Instant, std::time::Duration)> {
    let wall_expiry =
        std::time::UNIX_EPOCH.checked_add(std::time::Duration::from_secs(expires_at))?;
    let remaining = wall_expiry.duration_since(wall_now).unwrap_or_default();
    Some((monotonic_now.checked_add(remaining)?, remaining))
}

/// When a token arrived, on both clocks. It ages by the larger of their
/// elapsed times: the monotonic clock stops while the device sleeps, and a
/// wall clock set back counts as no time passing.
#[derive(Clone, Copy)]
pub(super) struct Received {
    at: Instant,
    wall: std::time::SystemTime,
}
impl Received {
    #[cfg(test)]
    pub(super) fn sample() -> Self {
        Self::at(Instant::now(), protocol::wall_now())
    }
    pub(super) fn at(at: Instant, wall: std::time::SystemTime) -> Self {
        Self { at, wall }
    }
    /// The monotonic instant this token has aged to, for comparing with its deadlines.
    pub(super) fn now(&self) -> Instant {
        let now = Instant::now();
        let wall = protocol::wall_now()
            .duration_since(self.wall)
            .unwrap_or_default();
        self.at.checked_add(wall).map_or(now, |aged| aged.max(now))
    }
}

#[derive(Clone)]
pub(crate) struct Assertion {
    pub(crate) header: Zeroizing<String>,
    pub(crate) expires_at: Instant,
    pub(crate) revision: String,
    pub(crate) viewer: String,
    pub(crate) relay: String,
    refresh_at: Instant,
    received: Received,
    /// The server that issued it; every later check asks that server.
    server: Weak<super::Inner>,
}
/// The sign-in reason a request carries when this device has no sign-in for a
/// community that needs one; relay.rs reports it as that community's refusal.
pub(crate) const SIGNED_OUT: &str = "Federated sign-in is required";
/// A request's failure while this device holds a saved sign-in it could not
/// check just now (`Snapshot::unconfirmed`). `errors.ts` retries it; the
/// relay never sees the request, so it is not a community refusal.
pub(crate) const UNCONFIRMED: &str = "Saved sign-in could not be confirmed";
#[derive(Clone)]
pub(crate) struct Authorization {
    pub(crate) assertion: Option<Assertion>,
    /// Set when the relay advertises NIP-FI but this app could not attach a
    /// token: the request goes without one and the relay decides (a shadow
    /// relay admits it). A missing-evidence refusal then reads as this reason.
    pub(crate) unsigned: Option<&'static str>,
    relay: String,
    discovery: Arc<Discovery>,
    socket: bool,
    /// The server the relay's host routed to, whose discovery this is.
    server: Weak<super::Inner>,
}
impl Authorization {
    pub(crate) fn header(&self) -> Option<&str> {
        self.assertion
            .as_ref()
            .map(|assertion| assertion.header.as_str())
    }
    /// The sign-in reason for a relay's missing-evidence refusal (NIP-FI's
    /// `401` / `auth-required: authentication required`), only when this
    /// request advertised NIP-FI and went without a token.
    pub(crate) fn refusal(&self, status: u16) -> Option<&'static str> {
        self.unsigned.filter(|_| status == 401)
    }

    #[cfg(test)]
    pub(crate) fn remaining(&self) -> std::time::Duration {
        self.assertion
            .as_ref()
            .map_or(std::time::Duration::MAX, Assertion::remaining)
    }
}
#[cfg(test)]
pub(crate) async fn test_live_authorization(
    identity: &IdentityHost,
    relay: &str,
    lifetime: std::time::Duration,
) -> (FederatedIdentity, Authorization) {
    let host = super::tests::host(Arc::new(super::tests::Memory::default()));
    {
        let mut state = host.state();
        state.session = Some(super::tests::record());
        state.snapshot.status = Status::SignedIn;
        state.restored = true;
    }
    let discovery = host
        .discovery_generation(
            relay,
            Some(("test-live-authorization".into(), CancellationToken::new())),
        )
        .unwrap();
    discovery.result.set(Ok(true)).unwrap();
    let authorization = Authorization {
        assertion: Some(Assertion {
            header: Zeroizing::new("Bearer fixture-assertion".into()),
            expires_at: Instant::now() + lifetime,
            revision: host.snapshot().revision,
            viewer: identity.viewer().await.unwrap(),
            relay: relay.into(),
            refresh_at: Instant::now(),
            received: Received::sample(),
            server: Arc::downgrade(&host.0),
        }),
        unsigned: None,
        relay: relay.into(),
        discovery,
        socket: false,
        server: Arc::downgrade(&host.0),
    };
    (host, authorization)
}
/// Keeps `authorization`'s assertion as the one issued for its relay, as
/// acquisition would; true while it is still kept.
#[cfg(test)]
pub(crate) async fn test_issued(
    host: &FederatedIdentity,
    authorization: &Authorization,
    keep: bool,
) -> bool {
    let assertion = authorization.assertion.as_ref().unwrap();
    let key = format!(
        "{}:{}:{}",
        assertion.revision, assertion.viewer, assertion.relay
    );
    let entry = host
        .0
        .assertions
        .lock()
        .unwrap()
        .entry(key)
        .or_default()
        .clone();
    let mut result = entry.result.lock().await;
    if keep {
        *result = Some(Ok(assertion.clone()));
    }
    matches!(&*result, Some(Ok(kept)) if kept.header == assertion.header)
}
impl Assertion {
    fn server(&self) -> Option<FederatedIdentity> {
        self.server.upgrade().map(FederatedIdentity)
    }
    /// Whether its session is still the issuing server's current one.
    fn current(&self) -> bool {
        self.server()
            .is_some_and(|server| server.current(&self.revision))
    }
    pub(crate) fn cancellation(&self) -> Result<CancellationToken, String> {
        self.server()
            .ok_or("Federated session changed")?
            .cancellation_for(&self.revision)
    }
    pub(crate) fn remaining(&self) -> std::time::Duration {
        self.expires_at
            .saturating_duration_since(self.received.now())
    }
    /// Time until a socket should renew: past this point a new connection
    /// mints a fresh assertion rather than reusing this one.
    pub(crate) fn renew_in(&self) -> std::time::Duration {
        self.refresh_at
            .saturating_duration_since(self.received.now())
    }
}
#[derive(Default)]
pub(super) struct Acquisition {
    completed: AtomicU64,
    result: Mutex<Option<Result<Assertion, Failure>>>,
    retry_at: Mutex<Option<Instant>>,
}
pub(super) type AssertionCache = std::collections::HashMap<String, Arc<Acquisition>>;

pub(super) struct Discovery {
    result: OnceCell<Result<bool, String>>,
    stop: CancellationToken,
    owner: Option<String>,
}
pub(super) type DiscoveryCache = std::collections::HashMap<String, Arc<Discovery>>;

/// No credential goes on discovery. The exact relay supplies only the requirement,
/// never the configured adapter destination.
pub(crate) async fn discovery(relay: &str) -> Result<bool, String> {
    let relay = canonical_relay(relay)?;
    let url = format!("https://{}/info", &relay[6..]);
    let client = protocol::client().map_err(str::to_owned)?;
    let document: serde_json::Value =
        protocol::json(|| client.get(&url).header("Accept", "application/nostr+json"))
            .await
            .map_err(|_| "Federated community discovery failed".to_owned())?;
    evaluate_discovery(&document).map_err(str::to_owned)
}
fn evaluate_discovery(document: &serde_json::Value) -> Result<bool, &'static str> {
    if !document.is_object() {
        return Err("Invalid federated community discovery");
    }
    let supports = match document.get("limitation") {
        Some(value) if !value.is_object() => return Err("Invalid federated community discovery"),
        value => match value.and_then(|v| v.get("federated_identity")) {
            None | Some(serde_json::Value::Bool(false)) => false,
            Some(serde_json::Value::Bool(true)) => true,
            _ => return Err("Invalid federated community discovery"),
        },
    };
    // `limitation.federated_identity` says a host supports NIP-FI, as a
    // shadow-mode host does too; `requires_nip_fi` says this community
    // requires it. A relay without the flag requires what it supports.
    let requires = match document.get("requires_nip_fi") {
        None => supports,
        Some(serde_json::Value::Bool(requires)) => *requires,
        Some(_) => return Err("Invalid federated community discovery"),
    };
    if !requires {
        return Ok(false);
    }
    let descriptor = document
        .get("federated_identity")
        .ok_or("Incomplete federated community discovery")?;
    if descriptor.get("core").and_then(|v| v.as_str()) != Some("client-attached")
        || descriptor
            .pointer("/assertion_freshness/class")
            .and_then(|v| v.as_str())
            != Some("offline-jwt")
        || !matches!(
            descriptor.pointer("/assertion_freshness/maximum_residual_upstream_revocation_seconds"),
            None | Some(serde_json::Value::Null)
        )
    {
        return Err("Unsupported federated community discovery");
    }
    Ok(true)
}

impl FederatedIdentity {
    fn discovery_generation(
        &self,
        relay: &str,
        connection: Option<(String, CancellationToken)>,
    ) -> Result<Arc<Discovery>, String> {
        let mut cache = self
            .0
            .discoveries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if connection.is_none() {
            if let Some(current) = cache.get(relay).filter(|entry| !entry.stop.is_cancelled()) {
                return Ok(current.clone());
            }
        }
        if !cache.contains_key(relay) && cache.len() >= 128 {
            return Err("Too many discovered communities".into());
        }
        let (owner, stop) = match connection {
            Some((id, stop)) => (Some(id), stop),
            None => (None, CancellationToken::new()),
        };
        let generation = Arc::new(Discovery {
            result: OnceCell::new(),
            stop,
            owner,
        });
        cache.insert(relay.into(), generation.clone());
        Ok(generation)
    }
    fn current_discovery(&self, relay: &str, generation: &Arc<Discovery>) -> bool {
        self.0
            .discoveries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(relay)
            .is_some_and(|current| Arc::ptr_eq(current, generation))
    }
    pub(crate) fn close_discovery(&self, id: &str) {
        for peer in self.peers() {
            peer.close_discovery(id);
        }
        for generation in self
            .0
            .discoveries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            if generation.owner.as_deref() == Some(id) {
                generation.stop.cancel();
            }
        }
    }
    /// Settles a relay's discovery without the network, as the relay's `/info` would.
    #[cfg(test)]
    pub(crate) fn discovered(&self, relay: &str, requires: bool) {
        let generation = self.discovery_generation(relay, None).unwrap();
        generation.result.set(Ok(requires)).unwrap();
    }
    pub(crate) fn clear_discoveries(&self) {
        for peer in self.peers() {
            peer.clear_discoveries();
        }
        for (_, generation) in self
            .0
            .discoveries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
        {
            generation.stop.cancel();
        }
    }
    /// NIP-FA: a manual retry asks the issuer again. Forgets the refusals
    /// cached for a canonical relay, under any session revision or viewer;
    /// automatic retries keep them. An acquisition still in progress, and an
    /// assertion already issued, stay.
    pub(crate) fn forget_refusals(&self, relay: &str) {
        let suffix = format!(":{relay}");
        self.0
            .assertions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, entry| {
                !key.ends_with(&suffix)
                    || !entry
                        .result
                        .try_lock()
                        .is_ok_and(|result| matches!(&*result, Some(Err(f)) if refused(f)))
            });
    }
    /// Whether a canonical relay requires NIP-FI, from the discovery shared
    /// with people's requests. A failure is reported and not kept.
    pub(crate) async fn requires_federated_identity(&self, relay: &str) -> Result<bool, String> {
        let generation = self.discovery_generation(relay, None)?;
        let result = generation
            .result
            .get_or_init(|| discovery(relay))
            .await
            .clone();
        if result.is_err() {
            let mut cache = self
                .0
                .discoveries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache
                .get(relay)
                .is_some_and(|current| Arc::ptr_eq(current, &generation))
            {
                cache.remove(relay);
            }
        }
        result
    }
    pub(crate) async fn assertion_for_socket(
        &self,
        identity: &IdentityHost,
        url: &Url,
        id: String,
        stop: CancellationToken,
    ) -> Result<Authorization, String> {
        self.acquire_for_relay(identity, url, Some((id, stop)))
            .await
    }
    pub(crate) async fn assertion_for_relay(
        &self,
        identity: &IdentityHost,
        url: &Url,
    ) -> Result<Authorization, String> {
        self.acquire_for_relay(identity, url, None).await
    }
    /// Routes the community to its sign-in server by host, never by what the relay says.
    async fn acquire_for_relay(
        &self,
        identity: &IdentityHost,
        url: &Url,
        connection: Option<(String, CancellationToken)>,
    ) -> Result<Authorization, String> {
        let relay = canonical_relay(&url.origin().ascii_serialization())?;
        self.server_for(&relay)?
            .acquire(identity, relay, connection)
            .await
    }
    async fn acquire(
        &self,
        identity: &IdentityHost,
        relay: String,
        connection: Option<(String, CancellationToken)>,
    ) -> Result<Authorization, String> {
        let socket = connection.is_some();
        let mut generation = self.discovery_generation(&relay, connection)?;
        let mut reacquired = false;
        let requires = loop {
            let result = generation
                .result
                .get_or_init(|| discovery(&relay))
                .await
                .clone();
            if generation.stop.is_cancelled()
                || (!socket && !self.current_discovery(&relay, &generation))
            {
                if socket || reacquired {
                    return Err("Federated community discovery changed".into());
                }
                // No HTTP operation has dispatched. Adopt the replacement once;
                // a dispatched read/write is never replayed by this acquisition.
                generation = self.discovery_generation(&relay, None)?;
                reacquired = true;
                continue;
            }
            break result;
        };
        let mut authorization = Authorization {
            assertion: None,
            unsigned: None,
            relay: relay.clone(),
            discovery: generation.clone(),
            socket,
            server: Arc::downgrade(&self.0),
        };
        let requires = match requires {
            Ok(requires) => requires,
            Err(error) => {
                let mut cache = self
                    .0
                    .discoveries
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if cache
                    .get(&relay)
                    .is_some_and(|current| Arc::ptr_eq(current, &generation))
                {
                    cache.remove(&relay);
                }
                return Err(error);
            }
        };
        if !requires {
            return Ok(authorization);
        }
        // Advertising NIP-FI is support, not a requirement (NIP-FI Discovery):
        // without a token the request goes plainly and the relay decides.
        const UNCONFIGURED: &str = "Federated identity is not configured for this community";
        let Some(config) = self.0.config.as_ref() else {
            authorization.unsigned = Some(UNCONFIGURED);
            return Ok(authorization);
        };
        if !config.matches_relay(&relay)? {
            authorization.unsigned = Some(UNCONFIGURED);
            return Ok(authorization);
        }
        let viewer = identity.viewer().await?;
        // Whether to send with the session, hold, or send without one is
        // decided in one read, in the restore's own step: a restore another
        // request starts meanwhile can't leave this one reading its
        // `Restoring` and going unsigned.
        let signed_in = self
            .restore_then(|state| {
                if state.closed {
                    return Ok(None);
                }
                match &state.session {
                    Some(session) if state.snapshot.status == Status::SignedIn => Ok(Some((
                        state.snapshot.revision.clone(),
                        session.clone(),
                        state.cancellation.clone(),
                    ))),
                    // A saved sign-in that this device could not check just
                    // now is not a sign-out: sending without a token would
                    // only earn the relay's sign-in refusal and blank the
                    // community. Fail the request as retryable instead; the
                    // next try checks again.
                    _ if state.snapshot.status == Status::Restoring
                        || state.snapshot.unconfirmed() =>
                    {
                        Err(UNCONFIRMED)
                    }
                    _ => Ok(None),
                }
            })
            .await?;
        let Some((revision, session, cancel)) = signed_in else {
            authorization.unsigned = Some(SIGNED_OUT);
            return Ok(authorization);
        };
        let key = format!("{revision}:{viewer}:{relay}");
        let entry = {
            let mut cache = self
                .0
                .assertions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !cache.contains_key(&key) && cache.len() >= 128 {
                return Err("Too many protected communities".into());
            }
            cache.entry(key).or_default().clone()
        };
        let observed = entry.completed.load(Ordering::Acquire);
        let mut cached = entry.result.lock().await;
        if !self.current(&revision) {
            return Err("Federated session changed".into());
        }
        if entry.completed.load(Ordering::Acquire) != observed {
            let result = cached.as_ref().ok_or("Federated acquisition unavailable")?;
            self.note_clock_offset(result.as_ref().err().and_then(|f| f.clock_offset));
            let assertion = result.as_ref().map_err(|failure| failure.code.to_owned())?;
            authorization.assertion = Some(assertion.clone());
            self.admit_authorization(identity, &authorization).await?;
            return Ok(authorization);
        }
        if let Some(Err(failure)) = cached
            .as_ref()
            .filter(|result| matches!(result, Err(f) if refused(f)))
        {
            // A cached refusal brings back the hint measured with it.
            self.note_clock_offset(failure.clock_offset);
            return Err(failure.code.into());
        }
        if let Some(assertion) = cached
            .as_ref()
            .and_then(|result| result.as_ref().ok())
            .filter(|assertion| assertion.received.now() < assertion.refresh_at)
        {
            self.note_clock_offset(None);
            authorization.assertion = Some(assertion.clone());
            self.admit_authorization(identity, &authorization).await?;
            return Ok(authorization);
        }
        if let Some(Err(failure)) = cached.as_ref() {
            if !transient_acquisition_failure(failure.code) {
                self.note_clock_offset(failure.clock_offset);
                return Err(failure.code.into());
            }
            let mut retry_at = entry.retry_at.lock().await;
            if retry_at.is_some_and(|deadline| Instant::now() < deadline) {
                self.note_clock_offset(failure.clock_offset);
                return Err(failure.code.into());
            }
            *retry_at = None;
        }
        let result = tokio::select! {
            _ = cancel.cancelled() => return Err("Federated session changed".into()),
            result = self.issue(identity, &relay, &viewer, &revision, &session.record.session_token, expiry(&session.record.expires_at).map_err(str::to_owned)? as u64) => result,
        };
        *cached = Some(result.clone());
        entry.completed.fetch_add(1, Ordering::Release);
        if result
            .as_ref()
            .is_err_and(|failure| transient_acquisition_failure(failure.code))
        {
            *entry.retry_at.lock().await = Some(Instant::now() + ACQUISITION_RETRY_COOLDOWN);
        }
        self.note_clock_offset(result.as_ref().err().and_then(|f| f.clock_offset));
        match result {
            Ok(assertion) => {
                authorization.assertion = Some(assertion);
                self.admit_authorization(identity, &authorization).await?;
                Ok(authorization)
            }
            Err(failure) => {
                let retired = {
                    let mut state = self.state();
                    if !state.closed && state.snapshot.revision == revision {
                        if failure.session_denied {
                            self.signal(super::SessionChange::Expired);
                            let reason = super::denial_reason(&session.record);
                            let code = (reason == super::endings::Reason::EndedByServer)
                                .then_some(failure.code);
                            state.ending = Some(super::Ended::of(&session, reason, code));
                            let retired = self.retire_state(
                                &mut state,
                                Status::ReauthenticationRequired,
                                Some(failure.code),
                            );
                            // Retiring clears the last session's hint; this
                            // refusal's own hint stays with it.
                            if failure.clock_offset.is_some() {
                                state.snapshot.clock_offset = failure.clock_offset;
                                self.publish(&state);
                            }
                            retired.map(|session| (session, state.snapshot.revision.clone()))
                        } else {
                            state.snapshot.failure = Some(failure.code);
                            self.publish(&state);
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some((session, revision)) = retired {
                    self.remove_retired(session, &revision).await;
                }
                Err(failure.code.into())
            }
        }
    }
    pub(crate) async fn admit_assertion(
        &self,
        identity: &IdentityHost,
        assertion: &Assertion,
    ) -> Result<(), String> {
        let viewer = identity.viewer().await?;
        if viewer != assertion.viewer || assertion.remaining().is_zero() || !assertion.current() {
            return Err("Federated authorization changed".into());
        }
        Ok(())
    }
    /// An admitted import can outlive discovery and assertion expiry, but not its FI session.
    pub(crate) fn authorization_session_current(&self, authorization: &Authorization) -> bool {
        authorization
            .assertion
            .as_ref()
            .is_none_or(Assertion::current)
    }
    fn discovery_current(&self, authorization: &Authorization) -> bool {
        !authorization.discovery.stop.is_cancelled()
            && (authorization.socket
                || authorization.server.upgrade().is_some_and(|server| {
                    FederatedIdentity(server)
                        .current_discovery(&authorization.relay, &authorization.discovery)
                }))
    }
    pub(crate) fn authorization_cancellation(
        &self,
        authorization: &Authorization,
    ) -> Result<CancellationToken, String> {
        match &authorization.assertion {
            Some(assertion) => assertion.cancellation(),
            None => Ok(CancellationToken::new()),
        }
    }
    pub(crate) async fn admit_authorization(
        &self,
        identity: &IdentityHost,
        authorization: &Authorization,
    ) -> Result<(), String> {
        if !self.discovery_current(authorization) {
            return Err("Federated community discovery changed".into());
        }
        if let Some(assertion) = &authorization.assertion {
            self.admit_assertion(identity, assertion).await?;
        }
        // Viewer lookup can wait behind native signing; validate after that await.
        if !self.discovery_current(authorization) {
            return Err("Federated community discovery changed".into());
        }
        Ok(())
    }
    pub(crate) async fn during_authorization<T>(
        &self,
        identity: &IdentityHost,
        authorization: &Authorization,
        operation: impl std::future::Future<Output = T>,
    ) -> Result<T, String> {
        self.admit_authorization(identity, authorization).await?;
        let guarded = async {
            if let Some(assertion) = &authorization.assertion {
                self.during(identity, assertion, operation).await
            } else {
                Ok(operation.await)
            }
        };
        let result = tokio::select! {
            _ = authorization.discovery.stop.cancelled() => return Err("Federated community discovery changed".into()),
            result = guarded => result?,
        };
        self.admit_authorization(identity, authorization).await?;
        Ok(result)
    }
    pub(crate) async fn during_admitted_operation<T>(
        &self,
        identity: &IdentityHost,
        authorization: &Authorization,
        mutation: bool,
        operation: impl std::future::Future<Output = T>,
    ) -> Result<T, String> {
        self.admit_authorization(identity, authorization).await?;
        let cancellation = self.authorization_cancellation(authorization)?;
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(admission_retired(mutation).into()),
            result = operation => result,
        };
        self.admit_response(identity, authorization, mutation)
            .await?;
        Ok(result)
    }
    pub(crate) async fn admit_response(
        &self,
        identity: &IdentityHost,
        authorization: &Authorization,
        mutation: bool,
    ) -> Result<(), String> {
        let Some(assertion) = &authorization.assertion else {
            return Ok(());
        };
        let viewer = identity.viewer().await.ok();
        if assertion.current() && viewer.as_deref() == Some(assertion.viewer.as_str()) {
            return Ok(());
        }
        Err(admission_retired(mutation).into())
    }
    pub(crate) async fn reject_assertion(&self, assertion: &Assertion) {
        let key = format!(
            "{}:{}:{}",
            assertion.revision, assertion.viewer, assertion.relay
        );
        let Some(server) = assertion.server() else {
            return;
        };
        let entry = server
            .0
            .assertions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .cloned();
        if let Some(entry) = entry {
            let mut cached = entry.result.lock().await;
            if cached
                .as_ref()
                .and_then(|result| result.as_ref().ok())
                .is_some_and(|current| current.header == assertion.header)
            {
                *cached = None;
            }
        }
    }
    pub(crate) async fn during<T>(
        &self,
        identity: &IdentityHost,
        assertion: &Assertion,
        operation: impl std::future::Future<Output = T>,
    ) -> Result<T, String> {
        self.admit_assertion(identity, assertion).await?;
        let cancel = assertion.cancellation()?;
        let remaining = assertion.remaining();
        let result = tokio::select! {
            _ = cancel.cancelled() => return Err("Federated authorization changed".into()),
            _ = tokio::time::sleep(remaining) => return Err("Federated authorization expired".into()),
            result = operation => result,
        };
        self.admit_assertion(identity, assertion).await?;
        Ok(result)
    }
    async fn issue(
        &self,
        identity: &IdentityHost,
        relay: &str,
        viewer: &str,
        revision: &str,
        token: &str,
        session_expiry: u64,
    ) -> Result<Assertion, Failure> {
        if viewer.len() != 64
            || !viewer
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("invalid-viewer".into());
        }
        // Field order and exact bytes are the NIP-FA assertion request contract.
        #[derive(serde::Serialize)]
        struct Body<'a> {
            nostr_pubkey: &'a str,
            relay_url: &'a str,
        }
        let body = serde_json::to_string(&Body {
            nostr_pubkey: viewer,
            relay_url: relay,
        })
        .map_err(|_| "invalid-request")?;
        if body.len() > 4096 {
            return Err("invalid-request".into());
        }
        let endpoint = self
            .0
            .config
            .as_ref()
            .ok_or("unconfigured")?
            .endpoint("/v1/identity/assertions");
        let client = protocol::client()?;
        let payload = hex::encode(Sha256::digest(body.as_bytes()));
        // Every transmitted attempt carries its own proof: the issuer accepts
        // each proof once, so a retry resending one would be refused as a
        // replay. The nonce keeps two attempts in one second distinct.
        let (payload, endpoint, body, client) = (&payload, &endpoint, &body, &client);
        let proof = move || async move {
            let mut nonce = [0u8; 16];
            getrandom::fill(&mut nonce).map_err(|_| "identity-unavailable")?;
            let proof = identity
                .sign(EventTemplate {
                    kind: 27235,
                    created_at: now()? as u64,
                    content: String::new(),
                    tags: vec![
                        vec!["u".into(), endpoint.to_string()],
                        vec!["method".into(), "POST".into()],
                        vec!["payload".into(), payload.clone()],
                        vec![
                            "nonce".into(),
                            nonce.iter().map(|b| format!("{b:02x}")).collect(),
                        ],
                    ],
                })
                .await
                .map_err(|_| "identity-unavailable")?;
            if proof.get("pubkey").and_then(|v| v.as_str()) != Some(viewer) {
                return Err(Failure::from("invalid-viewer"));
            }
            Ok::<_, Failure>(format!(
                "Nostr {}",
                STANDARD.encode(serde_json::to_vec(&proof).map_err(|_| "invalid-proof")?)
            ))
        };
        #[derive(Deserialize)]
        struct Issued {
            assertion: String,
            nostr_pubkey: String,
            expires_at: u64,
        }
        let proof = &proof;
        let (issued, request_start): (Issued, _) = protocol::json_with(move || async move {
            let proof = proof().await?;
            // The proof binds this session's token; a session replaced since
            // the call started refuses instead of sending the new one.
            let (auth, current) = self.authorization().ok_or("session-changed")?;
            if current != revision || auth.token.as_str() != token {
                return Err("session-changed".into());
            }
            Ok(auth
                .authorize(client.post(endpoint.clone()), "POST", endpoint)
                .await?
                .header("Nostr-Authorization", proof)
                .header("Content-Type", "application/json")
                .body(body.clone()))
        })
        .await?;
        let assertion = Zeroizing::new(issued.assertion);
        // Use one precise wall-clock sample for NumericDate validation and the
        // conversion to a monotonic deadline. Sampling the monotonic clock first
        // keeps the derived deadline at or before the issuer's whole-second exp.
        let monotonic_now = Instant::now();
        let wall_now = protocol::wall_now();
        let now = wall_now
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "clock-unavailable")?
            .as_secs();
        let minted = validate_jwt(
            &assertion,
            &issued.nostr_pubkey,
            issued.expires_at,
            viewer,
            relay,
            session_expiry,
            now,
        )?;
        let (expires_at, lifetime) = token_deadline(
            request_start,
            minted,
            issued.expires_at,
            wall_now,
            monotonic_now,
        )
        .ok_or("invalid-assertion")?;
        Ok(Assertion {
            header: Zeroizing::new(format!("Bearer {}", assertion.as_str())),
            expires_at,
            revision: revision.into(),
            viewer: viewer.into(),
            relay: relay.into(),
            refresh_at: expires_at - refresh_margin(lifetime),
            received: Received::at(monotonic_now, wall_now),
            server: Arc::downgrade(&self.0),
        })
    }
}

/// NIP-FA: the issuer refused, or its success response was rejected. These are
/// not retried automatically; the refusal stands for its session revision,
/// viewer and relay until one of them changes or the app restarts. A 401
/// `invalid_grant` decodes as `grant-refused`; on this route it is an
/// undefined 401 code, so it is terminal too (NIP-FA). A failure to sign
/// here is not the issuer's answer and is retried (`transient_acquisition_failure`).
fn refused(failure: &Failure) -> bool {
    matches!(
        failure.code,
        "adapter-refused"
            | "authorization-denied"
            | "binding-mismatch"
            | "clock-skew"
            | "fresh-authentication-required"
            | "grant-refused"
            | "invalid-dpop-proof"
            | "invalid-proof"
            | "invalid-response"
            | "invalid-assertion"
            | "response-too-large"
            | "sign-in-again"
    )
}
fn validate_jwt(
    token: &str,
    returned_key: &str,
    returned_expiry: u64,
    viewer: &str,
    relay: &str,
    session_expiry: u64,
    now: u64,
) -> Result<u64, Failure> {
    if token.len() > 8192 || token.chars().any(char::is_whitespace) || returned_key != viewer {
        return Err("invalid-assertion".into());
    }
    let parts: Vec<_> = token.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|part| part.is_empty()) {
        return Err("invalid-assertion".into());
    }
    let decode = |part: &str| -> Result<serde_json::Value, Failure> {
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(part)
                .map_err(|_| "invalid-assertion")?,
        );
        serde_json::from_slice(&bytes).map_err(|_| "invalid-assertion".into())
    };
    let header = decode(parts[0])?;
    let claims = decode(parts[1])?;
    let minted = numeric_date(&claims, "iat")
        .map(|iat| iat.ceil() as u64)
        .ok_or("invalid-assertion")?;
    // The raw `exp` must equal the returned expiry exactly, so a fractional
    // `exp` past it is refused rather than rounded into agreement.
    if numeric_date(&claims, "exp") != Some(returned_expiry as f64) {
        return Err("invalid-assertion".into());
    }
    let expiry = returned_expiry;
    if header.get("typ").and_then(|v| v.as_str()) != Some("nip-fi+jwt")
        || claims.get("aud").and_then(|v| v.as_str())
            != Some(format!("https://{}", &relay[6..]).as_str())
        || claims.get("nostr_pubkey").and_then(|v| v.as_str()) != Some(viewer)
        || expiry <= now
        || expiry > session_expiry
        || minted > expiry
    {
        return Err("invalid-assertion".into());
    }
    // Checked last: only a token sound in every other claim is refused
    // definitively for this clock. `clock-skew` is the human sign-in's
    // diagnosis, which CommunitySignIn explains; the agent path's same bound
    // (`agent::validate`) keeps `invalid-assertion` on purpose, since agent
    // failures have no such recovery copy.
    if minted > now.saturating_add(CLOCK_SKEW_SECS) {
        return Err("clock-skew".into());
    }
    Ok(minted)
}

#[cfg(test)]
mod tests {
    use super::super::testing::{raw, scripted_issuer};
    use super::*;

    #[test]
    fn sign_in_accepts_iat_120_s_ahead_and_names_clock_skew_at_121() {
        let (viewer, relay, now) = ("a".repeat(64), "wss://relay.example", 1_000_000);
        let check = |minted| {
            let token = jwt(&viewer, relay, minted, now + 600);
            validate_jwt(&token, &viewer, now + 600, &viewer, relay, now + 3600, now)
        };
        assert_eq!(check(now + 120), Ok(now + 120));
        assert_eq!(check(now + 121).unwrap_err().code, "clock-skew");
        // A fractional NumericDate `iat` is valid; it rounds up, so the
        // lifetime against the integer `exp` floors to whole seconds.
        let token = jwt_claims(
            &viewer,
            relay,
            serde_json::json!(now as f64 + 0.5),
            now + 600,
        );
        let minted = validate_jwt(&token, &viewer, now + 600, &viewer, relay, now + 3600, now);
        assert_eq!(minted, Ok(now + 1)); // lifetime 599 s, floor(599.5)

        // A fractional `exp` past the returned expiry is not rounded to match.
        let token = format!("{}.{}.eA", URL_SAFE_NO_PAD.encode(br#"{"typ":"nip-fi+jwt"}"#), URL_SAFE_NO_PAD.encode(serde_json::json!({"nostr_pubkey":viewer,"aud":"https://relay.example","iat":now,"exp":now as f64 + 600.5}).to_string()));
        let late = validate_jwt(&token, &viewer, now + 600, &viewer, relay, now + 600, now);
        assert_eq!(late.unwrap_err().code, "invalid-assertion");
    }

    #[test]
    fn token_deadline_counts_time_in_flight_whichever_way_the_clock_is_off() {
        let secs = std::time::Duration::from_secs;
        let start = Instant::now();
        let received = start + secs(20); // the issuer's reply took 20 s
        let real = 1_000_000u64;
        let (minted, exp) = (real + 10, real + 310); // 300 s issued
        let at = |offset: i64| std::time::UNIX_EPOCH + secs((real as i64 + 20 + offset) as u64);
        // Slow clock: bounded by request start + issued lifetime.
        let slow = token_deadline(start, minted, exp, at(-120), received).unwrap();
        assert_eq!(slow.0, start + secs(300));
        // Fast clock: bounded by its own wall-clock remainder.
        let fast = token_deadline(start, minted, exp, at(120), received).unwrap();
        assert_eq!(fast, (received + secs(170), secs(170)));
        // A short token spent in flight has no budget left.
        let (_, spent) = token_deadline(start, real, real + 15, at(-120), received).unwrap();
        assert!(spent.is_zero());
    }

    fn issued(viewer: &str, relay: &str, minted: u64, expires: u64) -> String {
        serde_json::json!({"assertion": jwt(viewer, relay, minted, expires), "nostr_pubkey": viewer, "expires_at": expires}).to_string()
    }

    #[tokio::test]
    async fn a_cached_token_handed_out_again_keeps_its_original_deadline() {
        let relay = "wss://relay.example";
        let url = Url::parse("https://relay.example").unwrap();
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let (base, _, bodies) = super::super::testing::issuer(&viewer, relay).await;
        let host = super::super::testing::signed_in(base, relay, true);
        let first = host.assertion_for_relay(&identity, &url).await.unwrap();
        let again = host.assertion_for_relay(&identity, &url).await.unwrap();
        let (first, again) = (first.assertion.unwrap(), again.assertion.unwrap());
        assert_eq!(first.expires_at, again.expires_at);
        assert_eq!(first.header.as_str(), again.header.as_str());
        // After an hour of sleep the monotonic clock hasn't moved, but the token is not reused.
        let woke = protocol::wall_now() + std::time::Duration::from_secs(3600);
        let slept = protocol::WALL_NOW.scope(woke, host.assertion_for_relay(&identity, &url));
        assert!(slept.await.is_err());
        drop(host);
        assert_eq!(bodies.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_token_with_no_lifetime_left_is_reported_and_then_fetched_again() {
        let relay = "wss://relay.example";
        let url = Url::parse("https://relay.example").unwrap();
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        // A slow clock: the 1 s token still looks current here on arrival.
        let minted = now().unwrap() as u64 + 60;
        let reply = |life| raw("200 OK", "", &issued(&viewer, relay, minted, minted + life));
        let (base, server) = scripted_issuer(vec![
            (std::time::Duration::from_secs(2), reply(1)),
            (std::time::Duration::ZERO, reply(60)),
        ])
        .await;
        let host = super::super::testing::signed_in(base, relay, true);
        assert!(host.assertion_for_relay(&identity, &url).await.is_err());
        let next = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(next.assertion.unwrap().remaining() > std::time::Duration::from_secs(55));
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[test]
    fn refresh_margin_leaves_short_lifetimes_half_their_time() {
        let secs = std::time::Duration::from_secs;
        assert_eq!(refresh_margin(secs(300)), secs(15));
        assert_eq!(refresh_margin(secs(30)), secs(15));
        assert_eq!(refresh_margin(secs(10)), secs(5));
        assert!(refresh_margin(std::time::Duration::ZERO).is_zero());
    }

    #[test]
    fn monotonic_expiry_preserves_subsecond_wall_clock_precision() {
        let wall_now = std::time::UNIX_EPOCH + std::time::Duration::from_millis(10_250);
        let monotonic_now = Instant::now();
        let (deadline, remaining) = monotonic_expiry(11, wall_now, monotonic_now).unwrap();
        assert_eq!(remaining, std::time::Duration::from_millis(750));
        assert_eq!(
            deadline,
            monotonic_now + std::time::Duration::from_millis(750)
        );

        let (_, expired) = monotonic_expiry(10, wall_now, monotonic_now).unwrap();
        assert!(expired.is_zero());

        assert!(monotonic_expiry(u64::MAX, std::time::UNIX_EPOCH, monotonic_now).is_none());
    }

    fn signed_in(host: &FederatedIdentity) {
        let mut state = host.state();
        state.session = Some(super::super::tests::record());
        state.snapshot.status = Status::SignedIn;
        state.restored = true;
    }

    async fn protected(
        host: &FederatedIdentity,
        identity: &IdentityHost,
        relay: &str,
        expires_at: Instant,
    ) -> Authorization {
        let discovery = host.discovery_generation(relay, None).unwrap();
        discovery.result.set(Ok(true)).unwrap();
        Authorization {
            unsigned: None,
            assertion: Some(Assertion {
                header: Zeroizing::new("Bearer fixture".into()),
                expires_at,
                revision: host.snapshot().revision,
                viewer: identity.viewer().await.unwrap(),
                relay: relay.into(),
                refresh_at: Instant::now(),
                received: Received::sample(),
                server: Arc::downgrade(&host.0),
            }),
            relay: relay.into(),
            discovery,
            socket: false,
            server: Arc::downgrade(&host.0),
        }
    }

    #[tokio::test]
    async fn a_true_decision_cannot_attach_after_replacement_during_native_viewer_lookup() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://relay.example";
        let old = host
            .discovery_generation(relay, Some(("old".into(), CancellationToken::new())))
            .unwrap();
        let authorization = Authorization {
            unsigned: None,
            assertion: Some(Assertion {
                header: Zeroizing::new("Bearer fixture".into()),
                expires_at: Instant::now() + std::time::Duration::from_secs(60),
                revision: host.snapshot().revision,
                viewer: identity.viewer().await.unwrap(),
                relay: relay.into(),
                refresh_at: Instant::now(),
                received: Received::sample(),
                server: Arc::downgrade(&host.0),
            }),
            relay: relay.into(),
            discovery: old,
            socket: false,
            server: Arc::downgrade(&host.0),
        };
        let (start, started) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let signing = identity.clone();
        let occupied = tokio::spawn(async move {
            signing
                .with_key(move |_, _| {
                    let _ = start.send(());
                    let _ = held.recv(); // Dropping release also frees the queue on panic.
                    Ok(())
                })
                .await
        });
        started.await.unwrap();
        let admission = host.admit_authorization(&identity, &authorization);
        tokio::pin!(admission);
        assert!(admission.as_mut().now_or_never().is_none());
        let next = host
            .discovery_generation(relay, Some(("next".into(), CancellationToken::new())))
            .unwrap();
        next.result.set(Ok(false)).unwrap();
        release.send(()).unwrap();
        assert_eq!(
            admission.await.err().as_deref(),
            Some("Federated community discovery changed")
        );
        occupied.await.unwrap().unwrap();
    }
    #[tokio::test]
    async fn ordinary_admission_is_fenced_before_dispatch_but_not_after_release() {
        use super::super::tests::{host, Memory};
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://127.0.0.1:9";
        let url = Url::parse(relay).unwrap();
        let old = host
            .discovery_generation(relay, Some(("old".into(), CancellationToken::new())))
            .unwrap();
        old.result.set(Ok(false)).unwrap();
        let authorization = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(authorization.header().is_none());
        host.admit_authorization(&identity, &authorization)
            .await
            .unwrap();
        let next = host
            .discovery_generation(relay, Some(("next".into(), CancellationToken::new())))
            .unwrap();
        next.result.set(Ok(true)).unwrap();
        assert_eq!(
            host.admit_authorization(&identity, &authorization)
                .await
                .err()
                .as_deref(),
            Some("Federated community discovery changed")
        );
        host.admit_response(&identity, &authorization, false)
            .await
            .unwrap();
        host.admit_response(&identity, &authorization, true)
            .await
            .unwrap();
    }
    #[tokio::test]
    async fn ordinary_operations_reuse_the_connection_discovery_without_a_network_round_trip() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://127.0.0.1:9").unwrap();
        let generation = host
            .discovery_generation(
                "wss://127.0.0.1:9",
                Some(("fixture".into(), CancellationToken::new())),
            )
            .unwrap();
        generation.result.set(Ok(false)).unwrap();
        for _ in 0..3 {
            assert!(
                matches!(
                    host.assertion_for_relay(&identity, &url).now_or_never(),
                    Some(Ok(Authorization {
                        unsigned: None,
                        assertion: None,
                        ..
                    }))
                ),
                "a valid ordinary decision must not start another discovery request"
            );
        }
    }
    #[tokio::test]
    async fn reconnect_fences_a_late_ordinary_decision_and_preserves_the_new_requirement() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://127.0.0.1:9";
        let url = Url::parse(relay).unwrap();
        let old = host
            .discovery_generation(relay, Some(("fixture".into(), CancellationToken::new())))
            .unwrap();
        let (start, started) = tokio::sync::oneshot::channel();
        let (release, held) = tokio::sync::oneshot::channel();
        let captured = old.clone();
        let discovering = tokio::spawn(async move {
            captured
                .result
                .get_or_init(|| async {
                    start.send(()).unwrap();
                    held.await.unwrap();
                    Ok(false)
                })
                .await
                .clone()
        });
        started.await.unwrap();
        let operation = host.assertion_for_relay(&identity, &url);
        tokio::pin!(operation);
        assert!(operation.as_mut().now_or_never().is_none());
        let next = host
            .discovery_generation(relay, Some(("fixture".into(), CancellationToken::new())))
            .unwrap();
        next.result.set(Ok(true)).unwrap();
        release.send(()).unwrap();
        let recovered = operation.await.unwrap();
        assert_eq!(
            recovered.refusal(401),
            Some("Federated identity is not configured for this community")
        );
        let dispatched = std::sync::atomic::AtomicUsize::new(0);
        host.during_admitted_operation(&identity, &recovered, false, async {
            dispatched.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap();
        assert_eq!(dispatched.load(Ordering::SeqCst), 1);
        assert_eq!(discovering.await.unwrap(), Ok(false));
        // The new requirement holds: without configuration the request goes
        // unsigned, and a missing-evidence refusal names the reason.
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(unsigned.assertion.is_none());
        assert_eq!(
            unsigned.refusal(401),
            Some("Federated identity is not configured for this community")
        );
        assert_eq!(unsigned.refusal(403), None);
        assert!(host.current_discovery(relay, &next));
    }
    #[test]
    fn valid_absent_or_false_flags_do_not_require_credentials() {
        for doc in [
            serde_json::json!({}),
            serde_json::json!({"limitation":{"federated_identity":false},"federated_identity":{}}),
        ] {
            assert!(!evaluate_discovery(&doc).unwrap());
        }
        let supported = serde_json::json!({"limitation":{"federated_identity":true},"federated_identity":{"core":"client-attached","assertion_freshness":{"class":"offline-jwt"}}});
        assert!(evaluate_discovery(&supported).unwrap());
        for (pointer, value) in [
            (
                "/federated_identity/core",
                serde_json::json!("server-fetched"),
            ),
            (
                "/federated_identity/assertion_freshness/class",
                serde_json::json!("online"),
            ),
        ] {
            let mut unsupported = supported.clone();
            *unsupported.pointer_mut(pointer).unwrap() = value;
            assert!(evaluate_discovery(&unsupported).is_err());
        }
        let mut bounded = supported.clone();
        bounded["federated_identity"]["assertion_freshness"]
            ["maximum_residual_upstream_revocation_seconds"] = serde_json::json!(60);
        assert!(evaluate_discovery(&bounded).is_err());
        for doc in [
            serde_json::json!(null),
            serde_json::json!({"limitation":{"federated_identity":"true"}}),
            serde_json::json!({"limitation":{"federated_identity":true}}),
        ] {
            assert!(evaluate_discovery(&doc).is_err());
        }
    }
    #[test]
    fn requires_nip_fi_decides_when_present_and_capability_otherwise() {
        let supported = serde_json::json!({"limitation":{"federated_identity":true},"federated_identity":{"core":"client-attached","assertion_freshness":{"class":"offline-jwt"}}});
        let with = |flag: serde_json::Value| {
            let mut doc = supported.clone();
            doc["requires_nip_fi"] = flag;
            doc
        };
        // Required: the descriptor checks still apply.
        assert!(evaluate_discovery(&with(serde_json::json!(true))).unwrap());
        let mut bare = with(serde_json::json!(true));
        bare.as_object_mut().unwrap().remove("federated_identity");
        assert!(evaluate_discovery(&bare).is_err());
        // Supported but not required, as a shadow-mode host says.
        assert!(!evaluate_discovery(&with(serde_json::json!(false))).unwrap());
        // Absent: the capability decides, as before the flag.
        assert!(evaluate_discovery(&supported).unwrap());
        for flag in [
            serde_json::json!("true"),
            serde_json::json!(1),
            serde_json::Value::Null,
        ] {
            assert!(evaluate_discovery(&with(flag)).is_err());
        }
    }
    #[tokio::test]
    async fn a_community_is_authorized_by_the_server_its_host_routes_to() {
        use super::super::{config::Config, tests::Memory};
        let peer = FederatedIdentity::with_store(
            Some(Config::parse(r#"{"version":1,"id":"peer","identityOrigin":"https://peer-identity.example","adapterBase":"https://peer-identity.example","apiBasePath":"/api/","communityHosts":["peer.example"]}"#).unwrap()),
            String::new(),
            String::new(),
            Arc::new(Memory::default()),
        );
        let first = FederatedIdentity::build(
            Some(Config::parse(r#"{"version":1,"id":"test","identityOrigin":"https://identity.example","adapterBase":"https://identity.example","apiBasePath":"/api/","communityHosts":["relay.example"]}"#).unwrap()),
            String::new(),
            String::new(),
            Arc::new(Memory::default()),
            vec![peer.clone()],
            None,
            None,
        );
        let identity = IdentityHost::fixture();
        peer.discovered("wss://peer.example", true);
        let url = Url::parse("https://peer.example/events").unwrap();
        // The peer, not the first server, decides: it is signed out.
        let unsigned = first.assertion_for_relay(&identity, &url).await.unwrap();
        assert_eq!(unsigned.refusal(401), Some("Federated sign-in is required"));
        first
            .admit_authorization(&identity, &unsigned)
            .await
            .unwrap();
        // Clearing the app's discoveries clears every server's.
        first.clear_discoveries();
        assert!(first
            .admit_authorization(&identity, &unsigned)
            .await
            .is_err());
    }
    #[tokio::test]
    async fn an_independent_socket_generation_does_not_retire_an_existing_socket() {
        use super::super::tests::{host, Memory};
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://relay.example";
        let stop = CancellationToken::new();
        let old = host
            .discovery_generation(relay, Some(("old".into(), stop.clone())))
            .unwrap();
        let assertion = Assertion {
            header: Zeroizing::new("Bearer fixture".into()),
            expires_at: Instant::now() + std::time::Duration::from_secs(60),
            revision: host.snapshot().revision,
            viewer: identity.viewer().await.unwrap(),
            relay: relay.into(),
            refresh_at: Instant::now(),
            received: Received::sample(),
            server: Arc::downgrade(&host.0),
        };
        let authorization = Authorization {
            unsigned: None,
            assertion: Some(assertion),
            relay: relay.into(),
            discovery: old,
            socket: true,
            server: Arc::downgrade(&host.0),
        };
        host.admit_authorization(&identity, &authorization)
            .await
            .unwrap();
        let next = host
            .discovery_generation(relay, Some(("next".into(), CancellationToken::new())))
            .unwrap();
        host.close_discovery("old");
        host.admit_authorization(&identity, &authorization)
            .await
            .unwrap();
        assert!(!next.stop.is_cancelled());
        stop.cancel(); // The old socket registry retires only its captured lifetime.
        assert!(host
            .admit_authorization(&identity, &authorization)
            .await
            .is_err());
        assert!(!next.stop.is_cancelled());
        host.close_discovery("next");
        assert!(next.stop.is_cancelled());
    }
    fn jwt(viewer: &str, relay: &str, minted: u64, expires: u64) -> String {
        jwt_claims(viewer, relay, minted.into(), expires)
    }
    fn jwt_claims(viewer: &str, relay: &str, minted: serde_json::Value, expires: u64) -> String {
        format!("{}.{}.eA", URL_SAFE_NO_PAD.encode(br#"{"typ":"nip-fi+jwt","alg":"ES256"}"#), URL_SAFE_NO_PAD.encode(serde_json::json!({"nostr_pubkey":viewer,"aud":format!("https://{}",&relay[6..]),"iat":minted,"exp":expires}).to_string()))
    }
    #[test]
    fn assertion_misuse_checks_require_key_exact_audience_and_bounded_session_lifetime() {
        let viewer = "ab".repeat(32);
        let relay = "wss://relay.example:8443";
        let valid = jwt(&viewer, relay, 100, 200);
        assert_eq!(
            validate_jwt(&valid, &viewer, 200, &viewer, relay, 250, 101).unwrap(),
            100
        );
        for lifetime in [300, 86400, 86401, 604800] {
            let expiry = 100 + lifetime;
            let token = jwt(&viewer, relay, 100, expiry);
            assert_eq!(
                validate_jwt(&token, &viewer, expiry, &viewer, relay, expiry, 101).unwrap(),
                100
            );
        }
        for (token, returned, expires, requested, community, session, time) in [
            (
                valid.clone(),
                "cd".repeat(32),
                200,
                viewer.clone(),
                relay,
                250,
                101,
            ),
            (
                valid.clone(),
                viewer.clone(),
                201,
                viewer.clone(),
                relay,
                250,
                101,
            ),
            (
                valid.clone(),
                viewer.clone(),
                200,
                viewer.clone(),
                "wss://other.example",
                250,
                101,
            ),
            (
                valid.clone(),
                viewer.clone(),
                200,
                viewer.clone(),
                relay,
                199,
                101,
            ),
            (
                valid.clone(),
                viewer.clone(),
                200,
                viewer.clone(),
                relay,
                250,
                200,
            ),
            (
                jwt(&viewer, relay, 100, 99),
                viewer.clone(),
                99,
                viewer.clone(),
                relay,
                250,
                98,
            ),
            (
                jwt(&viewer, relay, 222, 300),
                viewer.clone(),
                300,
                viewer.clone(),
                relay,
                350,
                101,
            ),
            (
                "bad.jwt".into(),
                viewer.clone(),
                200,
                viewer.clone(),
                relay,
                250,
                101,
            ),
        ] {
            assert!(
                validate_jwt(&token, &returned, expires, &requested, community, session, time)
                    .is_err()
            );
        }
        let sub = format!("{}.{}.eA", URL_SAFE_NO_PAD.encode(br#"{"typ":"nip-fi+jwt"}"#),URL_SAFE_NO_PAD.encode(serde_json::json!({"sub":viewer,"aud":"https://relay.example:8443","iat":100,"exp":200}).to_string()));
        assert!(validate_jwt(&sub, &viewer, 200, &viewer, relay, 250, 101).is_err());
    }
    /// An issuer that refuses every request with `status` and `body`, counting requests.
    async fn refusing_issuer(status: &'static str, body: &'static str) -> (String, Arc<AtomicU64>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/mount", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicU64::new(0));
        let counter = requests.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    if socket.read_exact(&mut byte).await.is_err() {
                        break;
                    }
                    head.push(byte[0]);
                }
                counter.fetch_add(1, Ordering::SeqCst);
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
                // Read the unread request body before closing: Windows resets a
                // socket closed with data unread, losing the reply.
                let _ = socket.shutdown().await;
                let _ = socket.read_to_end(&mut Vec::new()).await;
            }
        });
        (base, requests)
    }
    #[tokio::test]
    async fn a_terminal_refusal_is_not_reissued_by_later_operations() {
        let relay = "wss://relay.example";
        let url = Url::parse("https://relay.example").unwrap();
        let identity = IdentityHost::fixture();
        for (status, body, code) in [
            (
                "403 Forbidden",
                r#"{"error":"authorization_denied"}"#,
                "authorization-denied",
            ),
            (
                "400 Bad Request",
                r#"{"error":"invalid_proof"}"#,
                "invalid-proof",
            ),
            ("418 I'm a teapot", "{}", "adapter-refused"),
            (
                "401 Unauthorized",
                r#"{"error":"invalid_grant"}"#,
                "grant-refused",
            ),
            ("200 OK", "{}", "invalid-response"),
        ] {
            let (base, requests) = refusing_issuer(status, body).await;
            let host = super::super::testing::signed_in(base, relay, true);
            for _ in 0..2 {
                assert_eq!(
                    host.assertion_for_relay(&identity, &url)
                        .await
                        .err()
                        .as_deref(),
                    Some(code)
                );
            }
            assert_eq!(
                requests.load(Ordering::SeqCst),
                1,
                "{status}: a later operation must keep the refusal without asking the issuer again"
            );
            assert!(host.snapshot().status == Status::SignedIn);
        }
    }
    #[tokio::test]
    async fn a_new_session_revision_asks_the_issuer_again_after_a_terminal_refusal() {
        let relay = "wss://relay.example";
        let url = Url::parse("https://relay.example").unwrap();
        let identity = IdentityHost::fixture();
        let (base, requests) =
            refusing_issuer("403 Forbidden", r#"{"error":"authorization_denied"}"#).await;
        let host = super::super::testing::signed_in(base, relay, true);
        assert!(host.assertion_for_relay(&identity, &url).await.is_err());
        assert!(host.assertion_for_relay(&identity, &url).await.is_err());
        assert_eq!(requests.load(Ordering::SeqCst), 1);
        host.switch_account_for_test();
        assert_eq!(
            host.assertion_for_relay(&identity, &url)
                .await
                .err()
                .as_deref(),
            Some("authorization-denied")
        );
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }
    #[tokio::test]
    async fn human_issuance_retry_after_lost_response_signs_a_new_body_bound_proof() {
        use super::super::tests::{adapter_with_status, at_adapter, Memory};
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let relay = "wss://relay.example:8443";
        let minted = now().unwrap() as u64;
        let expires = minted + 86400;
        let (base, server) = adapter_with_status(vec![
            (0, serde_json::json!({})),
            (200, serde_json::json!({"assertion":jwt(&viewer,relay,minted,expires),"nostr_pubkey":viewer,"expires_at":expires})),
        ]).await;
        let host = at_adapter(Arc::new(Memory::default()), base);
        host.install_session(&mut host.state(), super::super::tests::record());
        host.issue(
            &identity,
            relay,
            &viewer,
            &host.snapshot().revision,
            "fixture-session-token",
            expires + 100,
        )
        .await
        .unwrap();
        let seen = server.await.unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body, seen[1].body);
        let events: Vec<nostr::event::Event> = seen
            .iter()
            .map(|wire| {
                let header = &wire
                    .headers
                    .iter()
                    .find(|(name, _)| name == "nostr-authorization")
                    .unwrap()
                    .1;
                serde_json::from_slice(
                    &STANDARD
                        .decode(header.strip_prefix("Nostr ").unwrap())
                        .unwrap(),
                )
                .unwrap()
            })
            .collect();
        for event in &events {
            event.verify().unwrap();
        }
        assert_ne!(events[0].id, events[1].id);
    }

    #[tokio::test]
    async fn issuance_wire_has_separate_session_and_body_bound_same_key_nostr_proof() {
        use super::super::tests::{adapter, at_adapter, Memory};
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let relay = "wss://relay.example:8443";
        let minted = now().unwrap() as u64;
        let expires = minted + 60;
        let (base,server)=adapter(vec![serde_json::json!({"assertion":jwt(&viewer,relay,minted,expires),"nostr_pubkey":viewer,"expires_at":expires})]).await;
        let endpoint = format!("{base}/v1/identity/assertions");
        let host = at_adapter(Arc::new(Memory::default()), base);
        host.install_session(&mut host.state(), super::super::tests::record());
        let assertion = host
            .issue(
                &identity,
                relay,
                &viewer,
                &host.snapshot().revision,
                "fixture-session-token",
                expires + 100,
            )
            .await
            .unwrap();
        assert!(assertion.header.starts_with("Bearer "));
        let seen = server.await.unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(
            seen[0].target,
            "POST /mount/v1/identity/assertions HTTP/1.1"
        );
        let expected = format!(r#"{{"nostr_pubkey":"{viewer}","relay_url":"{relay}"}}"#);
        assert_eq!(seen[0].body, expected.as_bytes());
        let headers = &seen[0].headers;
        assert_eq!(
            headers
                .iter()
                .filter(|(name, _)| name == "authorization")
                .map(|(_, value)| value.as_str())
                .collect::<Vec<_>>(),
            vec!["Bearer fixture-session-token"]
        );
        assert!(!headers.iter().any(
            |(name, _)| name == "nostr-federated-identity" || name == "x-bb-session-credential"
        ));
        let proof = headers
            .iter()
            .find(|(name, _)| name == "nostr-authorization")
            .unwrap()
            .1
            .strip_prefix("Nostr ")
            .unwrap();
        let proof: nostr::event::Event =
            serde_json::from_slice(&STANDARD.decode(proof).unwrap()).unwrap();
        proof.verify().unwrap();
        let proof = serde_json::to_value(proof).unwrap();
        assert_eq!(proof["pubkey"], viewer);
        assert_eq!(proof["kind"], 27235);
        let tags = proof["tags"].as_array().unwrap();
        assert_eq!(
            tags[..3],
            serde_json::json!([
                ["u", endpoint],
                ["method", "POST"],
                ["payload", hex::encode(Sha256::digest(expected.as_bytes()))]
            ])
            .as_array()
            .unwrap()[..]
        );
        assert_eq!(tags.len(), 4);
        assert_eq!(tags[3][0], "nonce");
        assert_eq!(tags[3][1].as_str().unwrap().len(), 32);
        assert!(
            assertion.remaining()
                <= std::time::UNIX_EPOCH
                    .checked_add(std::time::Duration::from_secs(expires))
                    .unwrap()
                    .duration_since(std::time::SystemTime::now())
                    .unwrap()
                    + std::time::Duration::from_millis(1)
        );
    }
    #[tokio::test(start_paused = true)]
    async fn retired_write_results_are_uncertain_and_do_not_offer_sign_in_retry() {
        use super::super::tests::{host, record, Memory};
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let assertion = Assertion {
            header: Zeroizing::new("Bearer fixture".into()),
            expires_at: Instant::now() + std::time::Duration::from_secs(60),
            revision: host.snapshot().revision,
            viewer: identity.viewer().await.unwrap(),
            relay: "wss://relay.example".into(),
            refresh_at: Instant::now(),
            received: Received::sample(),
            server: Arc::downgrade(&host.0),
        };
        {
            let mut state = host.state();
            state.session = Some(record());
            state.snapshot.status = Status::SignedIn;
            state.restored = true;
        }
        host.admit_assertion(&identity, &assertion).await.unwrap();
        let authorization = Authorization {
            unsigned: None,
            assertion: Some(assertion),
            relay: "wss://relay.example".into(),
            discovery: host
                .discovery_generation("wss://relay.example", None)
                .unwrap(),
            socket: false,
            server: Arc::downgrade(&host.0),
        };
        host.retire(Status::SignedOut, None);
        assert_eq!(host.admit_response(&identity, &authorization, true).await.unwrap_err(),
            "Write result could not be confirmed; it may have completed. Inspect the existing operation before retrying.");
        assert_eq!(
            host.admit_response(&identity, &authorization, false)
                .await
                .unwrap_err(),
            "Federated authorization changed"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn admitted_request_keeps_result_after_assertion_expiry_and_discovery_retirement() {
        use super::super::tests::{host, Memory};
        let host = host(Arc::new(Memory::default()));
        signed_in(&host);
        let identity = IdentityHost::fixture();
        let relay = "wss://relay.example";
        let authorization = protected(
            &host,
            &identity,
            relay,
            Instant::now() + std::time::Duration::from_secs(1),
        )
        .await;
        let (started, observed) = tokio::sync::oneshot::channel();
        let (release, held) = tokio::sync::oneshot::channel();
        let worker = host.clone();
        let request = tokio::spawn(async move {
            worker
                .during_admitted_operation(&identity, &authorization, false, async {
                    let _ = started.send(());
                    let _ = held.await;
                    42
                })
                .await
        });
        observed.await.unwrap();
        tokio::time::advance(std::time::Duration::from_secs(2)).await;
        let next = host
            .discovery_generation(
                relay,
                Some(("replacement".into(), CancellationToken::new())),
            )
            .unwrap();
        next.result.set(Ok(false)).unwrap();
        release.send(()).unwrap();
        assert_eq!(request.await.unwrap().unwrap(), 42);
    }

    #[tokio::test(start_paused = true)]
    async fn admitted_request_is_cancelled_when_its_federated_session_retires() {
        use super::super::tests::{host, Memory};
        let host = host(Arc::new(Memory::default()));
        signed_in(&host);
        let identity = IdentityHost::fixture();
        let authorization = protected(
            &host,
            &identity,
            "wss://relay.example",
            Instant::now() + std::time::Duration::from_secs(60),
        )
        .await;
        let (started, observed) = tokio::sync::oneshot::channel();
        let (release, held) = tokio::sync::oneshot::channel::<()>();
        let worker = host.clone();
        let request = tokio::spawn(async move {
            worker
                .during_admitted_operation(&identity, &authorization, true, async {
                    let _ = started.send(());
                    let _ = held.await;
                    42
                })
                .await
        });
        observed.await.unwrap();
        host.retire(Status::SignedOut, None);
        assert_eq!(
            request.await.unwrap().unwrap_err(),
            "Write result could not be confirmed; it may have completed. Inspect the existing operation before retrying."
        );
        assert!(release.send(()).is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn git_import_lease_ignores_assertion_and_discovery_retirement_but_not_session_retirement(
    ) {
        use super::super::tests::{host, Memory};
        let host = host(Arc::new(Memory::default()));
        signed_in(&host);
        let relay = "wss://relay.example";
        let authorization = protected(
            &host,
            &IdentityHost::fixture(),
            relay,
            Instant::now() + std::time::Duration::from_secs(1),
        )
        .await;

        tokio::time::advance(std::time::Duration::from_secs(2)).await;
        assert!(authorization.remaining().is_zero());
        let replacement = host
            .discovery_generation(
                relay,
                Some(("replacement".into(), CancellationToken::new())),
            )
            .unwrap();
        replacement.result.set(Ok(false)).unwrap();
        assert!(!host.current_discovery(relay, &authorization.discovery));
        assert!(host.authorization_session_current(&authorization));

        host.retire(Status::SignedOut, None);
        assert!(!host.authorization_session_current(&authorization));
    }

    #[tokio::test]
    async fn response_fence_rechecks_session_after_native_viewer_lookup() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        signed_in(&host);
        let identity = IdentityHost::fixture();
        let authorization = protected(
            &host,
            &identity,
            "wss://relay.example",
            Instant::now() + std::time::Duration::from_secs(60),
        )
        .await;
        let (started, observed) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let signing = identity.clone();
        let signer = tokio::spawn(async move {
            signing
                .with_key(move |_, _| {
                    let _ = started.send(());
                    let _ = held.recv();
                    Ok(())
                })
                .await
        });
        observed.await.unwrap();
        let admission = host.admit_response(&identity, &authorization, true);
        tokio::pin!(admission);
        assert!(admission.as_mut().now_or_never().is_none());
        host.retire(Status::SignedOut, None);
        release.send(()).unwrap();
        assert_eq!(admission.await.unwrap_err(), admission_retired(true));
        signer.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn near_expiry_assertion_is_refreshed_for_a_later_explicit_join() {
        use super::super::tests::{adapter, at_adapter, Memory};
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let relay = "wss://relay.example";
        let minted = now().unwrap() as u64;
        let first_expiry = minted + 30;
        let second_expiry = minted + 300;
        let (base, server) = adapter(vec![
            serde_json::json!({"assertion":jwt(&viewer,relay,minted,first_expiry),"nostr_pubkey":viewer,"expires_at":first_expiry}),
            serde_json::json!({"assertion":jwt(&viewer,relay,minted,second_expiry),"nostr_pubkey":viewer,"expires_at":second_expiry}),
        ])
        .await;
        let host = at_adapter(Arc::new(Memory::default()), base);
        signed_in(&host);
        host.discovered(relay, true);
        let url = Url::parse(relay).unwrap();
        let first = host.assertion_for_relay(&identity, &url).await.unwrap();
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(16)).await;
        tokio::time::resume();
        let second = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert_ne!(first.header(), second.header());
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn malformed_and_refused_assertion_responses_are_cached_for_the_session() {
        use super::super::tests::{adapter_with_status, at_adapter, Memory};
        for (status, body, expected) in [
            (
                200,
                serde_json::json!({"unexpected":true}),
                "invalid-response",
            ),
            (
                403,
                serde_json::json!({"error":"authorization_denied"}),
                "authorization-denied",
            ),
        ] {
            let (base, server) = adapter_with_status(vec![(status, body)]).await;
            let host = at_adapter(Arc::new(Memory::default()), base);
            signed_in(&host);
            let identity = IdentityHost::fixture();
            let relay = "wss://relay.example";
            host.discovered(relay, true);
            let url = Url::parse(relay).unwrap();
            for _ in 0..2 {
                assert_eq!(
                    host.assertion_for_relay(&identity, &url)
                        .await
                        .err()
                        .as_deref(),
                    Some(expected)
                );
            }
            assert_eq!(server.await.unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn a_manual_retry_asks_again_after_a_cached_refusal() {
        use super::super::tests::{adapter_with_status, at_adapter, Memory};
        for (status, error, code) in [
            (403, "authorization_denied", "authorization-denied"),
            (400, "invalid_grant", "sign-in-again"),
            (401, "invalid_dpop_proof", "invalid-dpop-proof"),
            (
                401,
                "fresh_authentication_required",
                "fresh-authentication-required",
            ),
        ] {
            let denied = serde_json::json!({ "error": error });
            let (base, server) =
                adapter_with_status(vec![(status, denied.clone()), (status, denied)]).await;
            let host = at_adapter(Arc::new(Memory::default()), base);
            signed_in(&host);
            let identity = IdentityHost::fixture();
            let relay = "wss://relay.example";
            host.discovered(relay, true);
            let url = Url::parse(relay).unwrap();
            let ask = || async {
                host.assertion_for_relay(&identity, &url)
                    .await
                    .err()
                    .as_deref()
                    .map(str::to_owned)
            };
            assert_eq!(ask().await.as_deref(), Some(code));
            // Another community's retry, or an automatic one, repeats the refusal.
            host.forget_refusals("wss://other.example");
            assert_eq!(ask().await.as_deref(), Some(code));
            // This community's manual retry asks the issuer again, once.
            host.forget_refusals(relay);
            assert_eq!(ask().await.as_deref(), Some(code));
            assert_eq!(ask().await.as_deref(), Some(code));
            let served = tokio::time::timeout(std::time::Duration::from_secs(5), server)
                .await
                .expect("the manual retry asks the issuer again");
            assert_eq!(served.unwrap().len(), 2, "{code}");
        }
    }

    #[test]
    fn a_local_signing_failure_is_retried_not_cached_as_a_refusal() {
        let failure = Failure::from("device-key-signing-unavailable");
        assert!(transient_acquisition_failure(failure.code));
        assert!(!refused(&failure));
    }

    #[tokio::test]
    async fn a_manual_retry_keeps_an_issued_assertion() {
        use super::super::tests::{adapter, at_adapter, Memory};
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let relay = "wss://relay.example";
        let minted = now().unwrap() as u64;
        let expires = minted + 60;
        let (base, server) = adapter(vec![serde_json::json!({"assertion":jwt(&viewer,relay,minted,expires),"nostr_pubkey":viewer,"expires_at":expires})]).await;
        let host = at_adapter(Arc::new(Memory::default()), base);
        signed_in(&host);
        host.discovered(relay, true);
        let url = Url::parse(relay).unwrap();
        let first = host.assertion_for_relay(&identity, &url).await.unwrap();
        host.forget_refusals(relay);
        // Served from the cache: the adapter answers only once.
        let again = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(first.header().is_some());
        assert_eq!(again.header(), first.header());
        assert_eq!(server.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn terminal_status_with_an_unreadable_body_stays_terminal_across_acquisition_cooldown() {
        use super::super::tests::{at_adapter, Memory};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for (status, kind) in [
            (400, "truncated"),
            (401, "truncated"),
            (403, "truncated"),
            (403, "oversize"),
            (403, "invalid-chunk"),
            (401, "held"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let requests = Arc::new(AtomicUsize::new(0));
            let counted = requests.clone();
            let server = tokio::spawn(async move {
                let mut held_bodies = tokio::task::JoinSet::new();
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut head = Vec::new();
                    while !head.ends_with(b"\r\n\r\n") {
                        head.push(socket.read_u8().await.unwrap());
                    }
                    counted.fetch_add(1, Ordering::SeqCst);
                    let body = match kind {
                        "oversize" => "Content-Length: 65537\r\nConnection: close\r\n\r\n",
                        "invalid-chunk" => {
                            "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\nnot-a-size\r\n"
                        }
                        "held" => "Content-Length: 20\r\nConnection: close\r\n\r\n",
                        _ => "Content-Length: 20\r\nConnection: close\r\n\r\n{",
                    };
                    // A clock 130 s behind: every refusal keeps that hint,
                    // including one whose body outlasts the deadline.
                    let date = (chrono::Utc::now() + chrono::Duration::seconds(130)).to_rfc2822();
                    let response = format!("HTTP/1.1 {status} Refused\r\nDate: {date}\r\n{body}");
                    socket.write_all(response.as_bytes()).await.unwrap();
                    if kind == "held" {
                        held_bodies.spawn(async move {
                            std::future::pending::<()>().await;
                            drop(socket);
                        });
                        continue;
                    }
                    let _ = socket.shutdown().await;
                }
            });
            let host = at_adapter(Arc::new(Memory::default()), base);
            signed_in(&host);
            let identity = IdentityHost::fixture();
            let relay = "wss://relay.example";
            host.discovered(relay, true);
            let url = Url::parse(relay).unwrap();
            let first = if kind == "held" {
                let received = Arc::new(tokio::sync::Notify::new());
                let request = super::super::protocol::HEADERS_RECEIVED
                    .scope(received.clone(), host.assertion_for_relay(&identity, &url));
                let advance = async {
                    received.notified().await;
                    // The client has classified the headers. The server keeps
                    // the body pending, so advance through the total deadline.
                    tokio::time::pause();
                    tokio::time::advance(
                        super::super::protocol::DEADLINE + std::time::Duration::from_secs(1),
                    )
                    .await;
                };
                let (result, ()) = tokio::join!(request, advance);
                tokio::time::resume();
                result.err()
            } else {
                host.assertion_for_relay(&identity, &url).await.err()
            };
            tokio::time::pause();
            tokio::time::advance(ACQUISITION_RETRY_COOLDOWN).await;
            tokio::time::resume();
            let second = host.assertion_for_relay(&identity, &url).await.err();
            // Both acquisitions completed: no deferred retry remains to dispatch.
            let count = requests.load(Ordering::SeqCst);
            server.abort();
            let _ = server.await;
            assert_eq!(
                count, 1,
                "terminal {status}/{kind} was issued again after cooldown"
            );
            assert_eq!(first.as_deref(), Some("adapter-refused"));
            assert_eq!(second.as_deref(), Some("adapter-refused"));
            assert!(
                host.snapshot()
                    .clock_offset
                    .is_some_and(|offset| offset >= 129),
                "{status}/{kind} lost its clock hint"
            );
            assert!(
                host.snapshot().status == Status::SignedIn,
                "an unreadable 401 cannot establish session invalidation"
            );
        }
    }

    #[tokio::test]
    async fn transient_assertion_failures_are_suppressed_until_the_cooldown_expires() {
        use super::super::tests::{adapter_with_status, at_adapter, Memory};
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        let relay = "wss://relay.example";
        let minted = now().unwrap() as u64;
        let expires = minted + 60;
        let reply = serde_json::json!({"assertion":jwt(&viewer,relay,minted,expires),"nostr_pubkey":viewer,"expires_at":expires});
        let (base, server) = adapter_with_status(vec![
            (503, serde_json::json!({"error":"busy"})),
            (503, serde_json::json!({"error":"busy"})),
            (503, serde_json::json!({"error":"busy"})),
            (200, reply),
        ])
        .await;
        let host = at_adapter(Arc::new(Memory::default()), base);
        signed_in(&host);
        host.discovered(relay, true);
        let url = Url::parse(relay).unwrap();
        assert_eq!(
            host.assertion_for_relay(&identity, &url)
                .await
                .err()
                .as_deref(),
            Some("network-unavailable")
        );
        tokio::time::pause();
        assert_eq!(
            host.assertion_for_relay(&identity, &url)
                .await
                .err()
                .as_deref(),
            Some("network-unavailable")
        );
        tokio::time::advance(ACQUISITION_RETRY_COOLDOWN).await;
        tokio::time::resume();
        assert!(host.assertion_for_relay(&identity, &url).await.is_ok());
        assert_eq!(server.await.unwrap().len(), 4);
    }
    #[tokio::test(start_paused = true)]
    async fn retirement_interrupts_a_pending_protected_operation_before_its_late_result() {
        use super::super::tests::{host, record, Memory};
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let viewer = identity.viewer().await.unwrap();
        {
            let mut state = host.state();
            state.session = Some(record());
            state.snapshot.status = Status::SignedIn;
            state.restored = true;
        }
        let assertion = Assertion {
            header: Zeroizing::new("Bearer fixture".into()),
            expires_at: Instant::now() + std::time::Duration::from_secs(60),
            revision: host.snapshot().revision,
            viewer,
            relay: "wss://relay.example".into(),
            refresh_at: Instant::now(),
            received: Received::sample(),
            server: Arc::downgrade(&host.0),
        };
        let (started, observed) = tokio::sync::oneshot::channel();
        let (late, held) = tokio::sync::oneshot::channel::<()>();
        let worker = host.clone();
        let task = tokio::spawn(async move {
            worker
                .during(&identity, &assertion, async {
                    let _ = started.send(());
                    let _ = held.await;
                    42
                })
                .await
        });
        observed.await.unwrap();
        host.retire(Status::SignedOut, None);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        assert!(
            late.send(()).is_err(),
            "the retired operation must be dropped"
        );
    }
    #[tokio::test]
    async fn finite_read_discovery_reacquires_once_and_stops_on_further_churn() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://127.0.0.1:9";
        let url = Url::parse(relay).unwrap();
        let old = host
            .discovery_generation(relay, Some(("old".into(), CancellationToken::new())))
            .unwrap();
        let (held, started) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let old_init = tokio::spawn(async move {
            old.result
                .get_or_init(|| async {
                    held.send(()).unwrap();
                    released.await.unwrap();
                    Ok(false)
                })
                .await
                .clone()
        });
        started.await.unwrap();
        let read = host.assertion_for_relay(&identity, &url);
        tokio::pin!(read);
        assert!(read.as_mut().now_or_never().is_none());
        let next = host
            .discovery_generation(relay, Some(("next".into(), CancellationToken::new())))
            .unwrap();
        let (held, started) = tokio::sync::oneshot::channel();
        let (release_next, released) = tokio::sync::oneshot::channel();
        let next_init = tokio::spawn(async move {
            next.result
                .get_or_init(|| async {
                    held.send(()).unwrap();
                    released.await.unwrap();
                    Ok(false)
                })
                .await
                .clone()
        });
        started.await.unwrap();
        release.send(()).unwrap();
        old_init.await.unwrap().unwrap();
        // The first replacement is adopted and held, rather than dispatched.
        assert!(read.as_mut().now_or_never().is_none());
        let newest = host
            .discovery_generation(relay, Some(("newest".into(), CancellationToken::new())))
            .unwrap();
        newest.result.set(Ok(false)).unwrap();
        release_next.send(()).unwrap();
        next_init.await.unwrap().unwrap();
        assert_eq!(
            read.await.err().as_deref(),
            Some("Federated community discovery changed")
        );
    }

    #[tokio::test]
    async fn finite_read_adopts_fresh_discovery_after_the_socket_closes() {
        use super::super::tests::{host, Memory};
        use futures_util::FutureExt;
        let host = host(Arc::new(Memory::default()));
        let identity = IdentityHost::fixture();
        let relay = "wss://127.0.0.1:9";
        let url = Url::parse(relay).unwrap();
        let old = host
            .discovery_generation(relay, Some(("closing".into(), CancellationToken::new())))
            .unwrap();
        let (held, started) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let init = tokio::spawn(async move {
            old.result
                .get_or_init(|| async {
                    held.send(()).unwrap();
                    released.await.unwrap();
                    Ok(false)
                })
                .await
                .clone()
        });
        started.await.unwrap();
        let read = host.assertion_for_relay(&identity, &url);
        tokio::pin!(read);
        assert!(read.as_mut().now_or_never().is_none());
        host.close_discovery("closing");
        host.discovered(relay, false);
        release.send(()).unwrap();
        init.await.unwrap().unwrap();
        let authorization = read.await.unwrap();
        let dispatched = std::sync::atomic::AtomicUsize::new(0);
        host.during_admitted_operation(&identity, &authorization, false, async {
            dispatched.fetch_add(1, Ordering::SeqCst);
        })
        .await
        .unwrap();
        assert_eq!(dispatched.load(Ordering::SeqCst), 1);
    }
    /// A saved sign-in the issuer could not be asked about is not a
    /// sign-out: the request fails as retryable, never goes without a token
    /// (which the relay would refuse and the window would show as signed
    /// out), and a later restore signs in without the browser.
    #[tokio::test]
    async fn a_saved_sign_in_that_could_not_be_checked_holds_the_request_then_recovers() {
        use super::super::tests::{adapter_with_status, at_adapter, record, Memory};
        let store = Arc::new(Memory::default());
        let session = record();
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        let mut replies = vec![(503, serde_json::json!({"error": "unavailable"})); 3];
        replies.push((
            200,
            serde_json::json!({"expires_at": "2099-01-01T00:00:00Z", "email": null}),
        ));
        let (base, server) = adapter_with_status(replies).await;
        let host = at_adapter(store.clone(), base);
        host.discovered("wss://relay.example", true);
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        let held = host.assertion_for_relay(&identity, &url).await;
        assert_eq!(held.err().as_deref(), Some(UNCONFIRMED));
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::Unavailable);
        assert_eq!(snapshot.failure, Some("network-unavailable"));
        // The saved session stays; nothing asked to sign in again.
        assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*session.raw));
        // Within the restore cooldown the next request is held as well.
        assert_eq!(
            host.assertion_for_relay(&identity, &url)
                .await
                .err()
                .as_deref(),
            Some(UNCONFIRMED)
        );
        host.state().restore_retry_at = None;
        let restored = host.restore().await;
        assert!(restored.status == Status::SignedIn);
        assert_eq!(restored.revision, session.record.revision);
        server.await.unwrap();
    }
    /// A session past its fixed lifetime still signs out: the request goes
    /// unsigned, so the relay's refusal reads as sign-in required.
    #[tokio::test]
    async fn an_expired_session_still_signs_out_and_says_why() {
        use super::super::endings::Reason;
        use super::super::tests::{host, record, Memory};
        let store = Arc::new(Memory::default());
        let mut expired = record();
        let session = Arc::get_mut(&mut expired).unwrap();
        session.record.expires_at = "2000-01-01T00:00:00Z".into();
        session.raw = zeroize::Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        let host = host(store.clone());
        {
            let mut state = host.state();
            state.session = Some(expired);
            state.snapshot.status = Status::SignedIn;
            state.restored = true;
        }
        host.discovered("wss://relay.example", true);
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(unsigned.assertion.is_none());
        assert_eq!(unsigned.refusal(401), Some(SIGNED_OUT));
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::ReauthenticationRequired);
        assert_eq!(snapshot.endings.last().unwrap().reason, Reason::Expired);
        assert!(store.raw.lock().unwrap().is_none());
    }
    /// The issuer ending the session still signs out, whatever this device
    /// last saw, and the ending names the server.
    #[tokio::test]
    async fn a_session_the_server_ended_still_signs_out_and_says_why() {
        use super::super::endings::Reason;
        use super::super::tests::{adapter_with_status, at_adapter, record, Memory};
        let store = Arc::new(Memory::default());
        *store.raw.lock().unwrap() = Some(record().raw.clone());
        let (base, server) =
            adapter_with_status(vec![(401, serde_json::json!({"error": "session_expired"}))]).await;
        let host = at_adapter(store.clone(), base);
        host.discovered("wss://relay.example", true);
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert_eq!(unsigned.refusal(401), Some(SIGNED_OUT));
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::ReauthenticationRequired);
        assert_eq!(snapshot.failure, Some("reauthentication-required"));
        let ending = snapshot.endings.last().unwrap();
        assert_eq!(ending.reason, Reason::EndedByServer);
        assert_eq!(ending.failure.as_deref(), Some("reauthentication-required"));
        assert!(store.raw.lock().unwrap().is_none());
        server.await.unwrap();
    }
    /// A request that decides while another request's restore is checking
    /// the saved sign-in waits for that check instead of reading its
    /// `Restoring` as signed out and going without a token.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_request_never_goes_unsigned_while_another_restore_checks() {
        use super::super::tests::{adapter_with_status, at_adapter, record, Memory};
        let store = Arc::new(Memory::default());
        *store.raw.lock().unwrap() = Some(record().raw.clone());
        let (base, server) =
            adapter_with_status(vec![(503, serde_json::json!({"error": "unavailable"}))]).await;
        let host = at_adapter(store.clone(), base);
        host.discovered("wss://relay.example", true);
        {
            // An earlier check failed on the network; its cooldown runs.
            let mut state = host.state();
            state.snapshot.status = Status::Unavailable;
            state.snapshot.failure = Some("network-unavailable");
            state.restore_retry_at =
                Some(tokio::time::Instant::now() + std::time::Duration::from_secs(60));
        }
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        // The first request stops in its viewer lookup.
        let release = identity.hold();
        let (worker, held, target) = (host.clone(), identity.clone(), url.clone());
        let before = identity.handles();
        let first = tokio::spawn(async move { worker.assertion_for_relay(&held, &target).await });
        while identity.handles() <= before {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        // Meanwhile the cooldown ends and a second restore starts checking.
        host.state().restore_retry_at = None;
        let (gate, reading) = std::sync::mpsc::channel();
        let (resume, resumed) = std::sync::mpsc::channel();
        *store.read_gate.lock().unwrap() = Some((gate, resumed));
        let second = host.clone();
        let restoring = tokio::spawn(async move { second.restore().await });
        tokio::task::spawn_blocking(move || reading.recv().unwrap())
            .await
            .unwrap();
        assert!(host.snapshot().status == Status::Restoring);
        release.send(()).unwrap();
        // The first request waits for that restore; then the check fails.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!first.is_finished());
        resume.send(()).unwrap();
        assert!(restoring.await.unwrap().status == Status::Unavailable);
        let decided = first.await.unwrap();
        assert_eq!(decided.err().as_deref(), Some(UNCONFIRMED));
        server.await.unwrap();
    }
    /// A session that has ended stays ended when secure storage can't remove
    /// its record: requests go without a token, so the relay asks to sign in
    /// again, instead of waiting for a check that can't change the answer.
    #[tokio::test]
    async fn an_ended_session_stays_ended_when_its_record_cannot_be_removed() {
        use super::super::tests::{host, record, Memory};
        let store = Arc::new(Memory::default());
        let mut expired = record();
        let session = Arc::get_mut(&mut expired).unwrap();
        session.record.expires_at = "2000-01-01T00:00:00Z".into();
        session.raw = zeroize::Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        store.busy.store(true, std::sync::atomic::Ordering::SeqCst);
        let host = host(store.clone());
        host.discovered("wss://relay.example", true);
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(unsigned.assertion.is_none());
        assert_eq!(unsigned.refusal(401), Some(SIGNED_OUT));
        let snapshot = host.snapshot();
        assert!(snapshot.status == Status::Unavailable);
        assert_eq!(snapshot.failure, Some("storage-busy"));
        assert!(snapshot.cleanup);
        assert!(!snapshot.unconfirmed());
        // The record stays marked as refused, so no later restore takes it.
        assert!(store.raw.lock().unwrap().is_some());
        assert!(host.restore().await.cleanup);
        // A restore dropped while its read is pending (a cancelled relay
        // request) doesn't forget the end either.
        let (held, reading) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        *store.read_gate.lock().unwrap() = Some((held, released));
        let worker = host.clone();
        let target = url.clone();
        let restoring = tokio::spawn(async move {
            let identity = IdentityHost::fixture();
            let _ = worker.assertion_for_relay(&identity, &target).await;
        });
        tokio::task::spawn_blocking(move || reading.recv().unwrap())
            .await
            .unwrap();
        restoring.abort();
        assert!(restoring.await.unwrap_err().is_cancelled());
        release.send(()).unwrap();
        // A later read that finds storage busy too leaves the end standing:
        // requests go unsigned instead of waiting on a check.
        store.load_busy.store(true, Ordering::SeqCst);
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(unsigned.assertion.is_none());
        let snapshot = host.snapshot();
        assert!(snapshot.cleanup);
        assert!(!snapshot.unconfirmed());
        // Once storage answers, the record is removed and the session ends.
        store.load_busy.store(false, Ordering::SeqCst);
        store.busy.store(false, Ordering::SeqCst);
        let snapshot = host.restore().await;
        assert!(snapshot.status == Status::SignedOut);
        assert!(!snapshot.cleanup);
        assert!(store.raw.lock().unwrap().is_none());
    }
    /// Signing out removes an ended session's record, and the end goes with
    /// it: a record another Buzz copy saves next, read while storage is busy,
    /// holds requests as unconfirmed instead of sending them unsigned.
    #[tokio::test]
    async fn a_sign_out_that_removes_an_ended_record_forgets_the_end() {
        use super::super::tests::{host, record, Memory};
        let store = Arc::new(Memory::default());
        let mut expired = record();
        let session = Arc::get_mut(&mut expired).unwrap();
        session.record.expires_at = "2000-01-01T00:00:00Z".into();
        session.raw = zeroize::Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        store.busy.store(true, Ordering::SeqCst);
        let host = host(store.clone());
        host.discovered("wss://relay.example", true);
        let identity = IdentityHost::fixture();
        let url = Url::parse("https://relay.example/events").unwrap();
        // The ended session's record can't be removed.
        let unsigned = host.assertion_for_relay(&identity, &url).await.unwrap();
        assert!(unsigned.assertion.is_none());
        assert!(host.snapshot().cleanup);
        // Signing out again removes it.
        store.busy.store(false, Ordering::SeqCst);
        let snapshot = host.sign_out(None).await;
        assert!(snapshot.status == Status::SignedOut);
        assert!(!snapshot.cleanup);
        assert!(store.raw.lock().unwrap().is_none());
        // Another copy signs in and saves its session; this copy then finds
        // storage busy. Nothing is known to have ended now.
        *store.raw.lock().unwrap() = Some(record().raw.clone());
        store.load_busy.store(true, Ordering::SeqCst);
        let held = host.assertion_for_relay(&identity, &url).await;
        assert_eq!(held.err().as_deref(), Some(UNCONFIRMED));
        let snapshot = host.snapshot();
        assert!(!snapshot.cleanup);
        assert!(snapshot.unconfirmed());
    }
    /// A removal that fails while a restore of the same revision runs (a
    /// session denied, then signing in again) keeps the end it reports: the
    /// restore settling on a failed read doesn't drop it.
    #[tokio::test]
    async fn a_removal_that_fails_during_a_restore_keeps_the_end() {
        use super::super::tests::{host, record, Memory};
        let store = Arc::new(Memory::default());
        let session = record();
        *store.raw.lock().unwrap() = Some(session.raw.clone());
        let host = host(store.clone());
        {
            let mut state = host.state();
            host.install_session(&mut state, session);
            state.restored = true;
        }
        // The session is denied and retired; its removal waits its turn.
        let (retired, revision) = host.retire(Status::ReauthenticationRequired, None);
        let retired = retired.unwrap();
        host.state().restored = false;
        // Signing in again restores first, and that restore's read is held.
        let (held, loading) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        *store.load_gate.lock().unwrap() = Some((held, released));
        let worker = host.clone();
        let restoring = tokio::spawn(async move { worker.restore().await });
        tokio::task::spawn_blocking(move || loading.recv().unwrap())
            .await
            .unwrap();
        // Meanwhile removing the denied session's record fails.
        store.busy.store(true, Ordering::SeqCst);
        host.remove_retired(retired, &revision).await;
        assert!(host.snapshot().cleanup);
        // Then the restore's read finds storage busy too.
        store.load_busy.store(true, Ordering::SeqCst);
        release.send(()).unwrap();
        let snapshot = restoring.await.unwrap();
        assert!(snapshot.cleanup);
        assert!(host.state().ended);
        assert!(!snapshot.unconfirmed());
        // The next restore, storage still busy, still reports the end.
        let snapshot = host.restore().await;
        assert!(snapshot.cleanup);
        assert!(!snapshot.unconfirmed());
    }

    /// Every way a restore can settle while a denied session's removal runs
    /// outside `operation` (from `recheck` or a refused assertion), crossed
    /// with when that removal finishes and how. Each cell checks the end,
    /// the cleanup flag, the failure and the status the settle leaves, then
    /// what the next sign-in finds once another copy has saved its session
    /// and storage is busy, directly or after a sign-out. An end stands only
    /// while the retired record may still be stored: a removal failed, and
    /// nothing since found the record gone or replaced, or removed it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn every_restore_settle_keeps_an_end_only_while_its_record_may_remain() {
        use ends::{Cell, Path, Removal, Settle, Then};
        let mut wrong = Vec::new();
        let mut cells = 0;
        for path in [Path::Recheck, Path::Assertion] {
            for removal in Removal::ALL {
                for settle in Settle::ALL {
                    for then in [Then::SignIn, Then::SignOut] {
                        cells += 1;
                        let cell = Cell {
                            path,
                            removal,
                            settle,
                            then,
                        };
                        let run = tokio::spawn(cell.run());
                        let limit = std::time::Duration::from_secs(20);
                        match tokio::time::timeout(limit, run).await {
                            Ok(Ok(Ok(()))) => {}
                            Ok(Ok(Err(why))) => wrong.push(format!("{cell:?}: {why}")),
                            Ok(Err(panic)) => {
                                wrong.push(format!("{cell:?}: panicked: {}", ends::message(panic)))
                            }
                            Err(_) => wrong.push(format!("{cell:?}: timed out")),
                        }
                    }
                }
            }
        }
        assert_eq!(cells, 220);
        assert!(
            wrong.is_empty(),
            "{} of {cells} cells wrong:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }
    /// A sign-out with no session removes whatever record is stored. One
    /// replaced or removed since its read is not a failed removal: nothing
    /// is reported as left to clean up, so requests aren't sent unsigned
    /// and "Try again" can't delete the other copy's record.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_that_finds_the_record_replaced_reports_no_cleanup() {
        use super::super::tests::{host, record, Memory};
        let store = Arc::new(Memory::default());
        *store.raw.lock().unwrap() = Some(record().raw.clone());
        let host = host(store.clone());
        host.state().restored = true;
        let (held, reading) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        *store.read_gate.lock().unwrap() = Some((held, released));
        let worker = host.clone();
        let signing_out = tokio::spawn(async move { worker.sign_out(None).await });
        tokio::task::spawn_blocking(move || reading.recv().unwrap())
            .await
            .unwrap();
        let newer = record();
        *store.raw.lock().unwrap() = Some(newer.raw.clone());
        release.send(()).unwrap();
        let snapshot = signing_out.await.unwrap();
        assert!(snapshot.status == Status::SignedOut);
        assert_eq!(snapshot.failure, None);
        assert!(!snapshot.cleanup);
        assert!(!host.state().ended);
        assert_eq!(store.raw.lock().unwrap().as_deref(), Some(&*newer.raw));
    }
    mod ends {
        use super::super::super::tests::{adapter_with_status, at_adapter, record, Memory};
        use super::super::super::{Session, Status};
        use crate::identity::IdentityHost;
        use std::sync::atomic::Ordering;
        use std::sync::mpsc::{channel, Receiver, Sender};
        use std::sync::Arc;
        use url::Url;
        type Slot = std::sync::Mutex<Option<super::super::super::agent::grant::tests::Gate>>;

        /// What denied the session, then removed its record outside `operation`.
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(super) enum Path {
            Recheck,
            Assertion,
        }
        /// When the denied session's removal finishes, and how.
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(super) enum Removal {
            /// Removed before the restore began.
            Done,
            /// Failed before the restore began: the end is known when it starts.
            Before,
            /// Removed while the restore's read was held.
            Succeeds,
            /// Failed while the restore's read was held.
            Fails,
            /// Failed after the restore settled, finding the item's lock held.
            Late,
        }
        impl Removal {
            pub(super) const ALL: [Self; 5] = [
                Self::Done,
                Self::Before,
                Self::Succeeds,
                Self::Fails,
                Self::Late,
            ];
        }
        /// What storage and the adapter answer the restore.
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(super) enum Settle {
            /// The read finds storage busy.
            Busy,
            /// The item can't be read as a record.
            Corrupt,
            /// No record is stored.
            Empty,
            /// The retired record, marked refused; removing it succeeds.
            RefusedRemoved,
            /// The retired record, marked refused; removing it fails.
            RefusedKept,
            /// The retired record, marked refused, which another copy
            /// replaces before the restore can remove it.
            Replaced,
            /// Another copy's session, which the adapter confirms.
            Found,
            /// An expired record, denied; removing it succeeds.
            DeniedRemoved,
            /// An expired record, denied; removing it fails.
            DeniedKept,
            /// Another copy's session; the adapter can't be reached.
            Unreachable,
            /// The restore is dropped while its read is held.
            Cancelled,
        }
        impl Settle {
            pub(super) const ALL: [Self; 11] = [
                Self::Busy,
                Self::Corrupt,
                Self::Empty,
                Self::RefusedRemoved,
                Self::RefusedKept,
                Self::Replaced,
                Self::Found,
                Self::DeniedRemoved,
                Self::DeniedKept,
                Self::Unreachable,
                Self::Cancelled,
            ];
        }
        /// What happens once the restore settles.
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(super) enum Then {
            /// Another copy signs in; this one's sign-in finds storage busy.
            SignIn,
            /// This copy signs out first, then the same.
            SignOut,
        }
        #[derive(Clone, Copy, Debug)]
        pub(super) struct Cell {
            pub(super) path: Path,
            pub(super) removal: Removal,
            pub(super) settle: Settle,
            pub(super) then: Then,
        }
        /// What a settled cell should hold.
        #[derive(Debug, PartialEq)]
        struct Expected {
            cleanup: bool,
            ended: bool,
            failure: Option<&'static str>,
            status: String,
        }
        fn status(status: Status) -> String {
            serde_json::to_string(&status).unwrap()
        }
        pub(super) fn message(error: tokio::task::JoinError) -> String {
            match error.try_into_panic() {
                Ok(panic) => panic
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_owned()))
                    .unwrap_or_default(),
                Err(error) => error.to_string(),
            }
        }
        /// Holds the next use of `slot`: returns its signal and its release.
        fn hold(slot: &Slot) -> (Receiver<()>, Sender<()>) {
            let (held, reached) = channel();
            let (release, released) = channel();
            *slot.lock().unwrap() = Some((held, released));
            (reached, release)
        }
        async fn reached(signal: Receiver<()>) {
            tokio::task::spawn_blocking(move || signal.recv().unwrap())
                .await
                .unwrap();
        }
        fn expired() -> Arc<Session> {
            let mut expired = record();
            let session = Arc::get_mut(&mut expired).unwrap();
            session.record.expires_at = "2000-01-01T00:00:00Z".into();
            session.raw = zeroize::Zeroizing::new(serde_json::to_vec(&session.record).unwrap());
            expired
        }
        impl Cell {
            fn expected(self) -> Expected {
                use Settle::*;
                // A removal reported failed since the restore cleared the flag.
                let reported = matches!(self.removal, Removal::Fails | Removal::Late);
                let before = self.removal == Removal::Before;
                let ended = match self.settle {
                    RefusedKept | DeniedKept => true,
                    Empty | RefusedRemoved | Replaced | DeniedRemoved | Found => false,
                    // A read that doesn't answer keeps an end known before.
                    Busy | Cancelled => reported || before,
                    Corrupt | Unreachable => reported,
                };
                let cleanup = match self.settle {
                    // Dropped after the restore cleared the flag.
                    Cancelled => reported,
                    _ => ended,
                };
                let late = self.removal == Removal::Late;
                let failure = match self.settle {
                    Found | Empty | RefusedRemoved => None,
                    DeniedRemoved => Some("reauthentication-required"),
                    Busy | RefusedKept | DeniedKept => Some("storage-busy"),
                    Replaced => Some("session-changed"),
                    Corrupt if late => Some("storage-busy"),
                    Corrupt => Some("storage-corrupt"),
                    Unreachable if late => Some("storage-busy"),
                    Unreachable => Some("network-unavailable"),
                    Cancelled => reported.then_some("storage-busy"),
                };
                let settled = match self.settle {
                    _ if cleanup => Status::Unavailable,
                    Found => Status::SignedIn,
                    Empty | RefusedRemoved => Status::SignedOut,
                    DeniedRemoved => Status::ReauthenticationRequired,
                    Busy | Corrupt | Unreachable | Replaced => Status::Unavailable,
                    Cancelled | RefusedKept | DeniedKept => Status::Restoring,
                };
                Expected {
                    cleanup,
                    ended,
                    failure,
                    status: status(settled),
                }
            }
            pub(super) async fn run(self) -> Result<(), String> {
                let store = Arc::new(Memory::default());
                let retired = record();
                *store.raw.lock().unwrap() = Some(retired.raw.clone());
                let mut replies = vec![(401, serde_json::json!({"error": "session_expired"}))];
                match self.settle {
                    Settle::Found => replies.push((
                        200,
                        serde_json::json!({"expires_at": "2099-01-01T00:00:00Z", "email": null}),
                    )),
                    Settle::Unreachable => {
                        replies.push((503, serde_json::json!({"error": "unavailable"})))
                    }
                    _ => {}
                }
                let (base, server) = adapter_with_status(replies).await;
                let host = at_adapter(store.clone(), base);
                host.discovered("wss://relay.example", true);
                {
                    let mut state = host.state();
                    host.install_session(&mut state, retired.clone());
                    state.restored = true;
                }
                let url = Url::parse("https://relay.example/events").unwrap();

                // The session is denied and retired; its removal starts.
                let pending = matches!(
                    self.removal,
                    Removal::Succeeds | Removal::Fails | Removal::Late
                );
                let removal = pending.then(|| hold(&store.remove_gate));
                store
                    .busy
                    .store(self.removal == Removal::Before, Ordering::SeqCst);
                let (worker, revision, path) =
                    (host.clone(), retired.record.revision.clone(), self.path);
                let target = url.clone();
                let mut denial = Some(tokio::spawn(async move {
                    match path {
                        Path::Recheck => worker.recheck(&revision).await,
                        Path::Assertion => {
                            let identity = IdentityHost::fixture();
                            let _ = worker.assertion_for_relay(&identity, &target).await;
                        }
                    }
                }));
                let release_removal = match removal {
                    Some((removing, release)) => {
                        reached(removing).await;
                        Some(release)
                    }
                    None => {
                        denial.take().unwrap().await.map_err(message)?;
                        None
                    }
                };
                store.busy.store(false, Ordering::SeqCst);
                if host.current(&retired.record.revision) {
                    return Err("the denial did not retire the session".into());
                }

                // Signing in again restores first; the restore's read is held.
                host.state().restored = false;
                let (loading, release_load) = hold(&store.load_gate);
                let worker = host.clone();
                let restoring = tokio::spawn(async move { worker.restore().await });
                reached(loading).await;
                if let Removal::Succeeds | Removal::Fails = self.removal {
                    store
                        .busy
                        .store(self.removal == Removal::Fails, Ordering::SeqCst);
                    release_removal.as_ref().unwrap().send(()).unwrap();
                    denial.take().unwrap().await.map_err(message)?;
                    store.busy.store(false, Ordering::SeqCst);
                }

                // Then storage and the adapter answer.
                let kept = matches!(self.settle, Settle::RefusedKept | Settle::DeniedKept);
                let stored = match self.settle {
                    Settle::Busy | Settle::Cancelled => None,
                    Settle::Corrupt => Some(Some(zeroize::Zeroizing::new(b"{}".to_vec()))),
                    Settle::Empty => Some(None),
                    Settle::RefusedRemoved | Settle::RefusedKept | Settle::Replaced => {
                        Some(Some(retired.raw.clone()))
                    }
                    Settle::Found | Settle::Unreachable => Some(Some(record().raw.clone())),
                    Settle::DeniedRemoved | Settle::DeniedKept => Some(Some(expired().raw.clone())),
                };
                if let Some(stored) = stored {
                    *store.raw.lock().unwrap() = stored;
                    *store.refusal.lock().unwrap() = matches!(
                        self.settle,
                        Settle::RefusedRemoved | Settle::RefusedKept | Settle::Replaced
                    )
                    .then(|| retired.record.revision.clone());
                }
                store
                    .load_busy
                    .store(self.settle == Settle::Busy, Ordering::SeqCst);
                store.busy.store(kept, Ordering::SeqCst);
                if self.settle == Settle::Cancelled {
                    restoring.abort();
                    if !restoring.await.is_err_and(|error| error.is_cancelled()) {
                        return Err("the restore was not cancelled".into());
                    }
                    release_load.send(()).unwrap();
                } else if self.settle == Settle::Replaced {
                    // The restore reads the record; then another copy saves its own.
                    let (reading, release_read) = hold(&store.read_gate);
                    release_load.send(()).unwrap();
                    reached(reading).await;
                    *store.raw.lock().unwrap() = Some(record().raw.clone());
                    release_read.send(()).unwrap();
                    restoring.await.map_err(message)?;
                } else {
                    release_load.send(()).unwrap();
                    restoring.await.map_err(message)?;
                }
                store.load_busy.store(false, Ordering::SeqCst);
                store.busy.store(false, Ordering::SeqCst);
                if self.removal == Removal::Late {
                    store.contended.store(true, Ordering::SeqCst);
                    release_removal.as_ref().unwrap().send(()).unwrap();
                    denial.take().unwrap().await.map_err(message)?;
                    store.contended.store(false, Ordering::SeqCst);
                }
                let got = {
                    let state = host.state();
                    Expected {
                        cleanup: state.snapshot.cleanup,
                        ended: state.ended,
                        failure: state.snapshot.failure,
                        status: status(state.snapshot.status),
                    }
                };
                let want = self.expected();
                // Go on to the next sign-in either way, to show what it finds.
                let mut wrong = Vec::new();
                if got != want {
                    wrong.push(format!("settled as {got:?}, want {want:?}"));
                }

                // What the next sign-in finds.
                let ends = match self.then {
                    Then::SignIn if self.settle == Settle::Found => {
                        server.await.map_err(message)?;
                        return if wrong.is_empty() {
                            Ok(())
                        } else {
                            Err(wrong.join("; "))
                        };
                    }
                    Then::SignIn => want.ended,
                    Then::SignOut => {
                        let snapshot = host.sign_out(None).await;
                        // Signing out with no session removes whatever is
                        // stored; an unreadable item can't be removed.
                        let corrupt = self.settle == Settle::Corrupt;
                        let ended = host.state().ended;
                        if snapshot.cleanup != corrupt || ended != corrupt {
                            wrong.push(format!(
                                "signed out with cleanup={} ended={ended}, want {corrupt}",
                                snapshot.cleanup
                            ));
                        }
                        corrupt
                    }
                };
                *store.raw.lock().unwrap() = Some(record().raw.clone());
                *store.refusal.lock().unwrap() = None;
                {
                    let mut state = host.state();
                    // As `sign_in` does when another copy's record is stored.
                    if state.restored && state.session.is_none() {
                        state.restored = false;
                    }
                    state.restore_retry_at = None;
                }
                store.load_busy.store(true, Ordering::SeqCst);
                let identity = IdentityHost::fixture();
                let answer = host.assertion_for_relay(&identity, &url).await;
                match (&answer, ends) {
                    (Ok(unsigned), true) if unsigned.assertion.is_none() => {}
                    (Err(held), false) if held == super::UNCONFIRMED => {}
                    (Ok(sent), _) => wrong.push(format!(
                        "the next sign-in went {}, want {}",
                        if sent.assertion.is_none() {
                            "unsigned"
                        } else {
                            "signed"
                        },
                        if ends { "unsigned" } else { "held" }
                    )),
                    (Err(held), _) => wrong.push(format!(
                        "the next sign-in failed with {held:?}, want {}",
                        if ends { "unsigned" } else { "held" }
                    )),
                }
                server.await.map_err(message)?;
                if wrong.is_empty() {
                    Ok(())
                } else {
                    Err(wrong.join("; "))
                }
            }
        }
    }
}
