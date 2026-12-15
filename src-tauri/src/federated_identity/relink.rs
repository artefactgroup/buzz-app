//! Explicit local-agent re-enrollment after a generation-bound server consent.
//! No keys, grants or account credentials cross IPC; saved agent rows remain unchanged.
use super::{FederatedIdentity, Status};
use crate::{app_agents::AppAgentHost, identity::IdentityHost};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
pub(crate) struct Candidate {
    pubkey: String,
    name: String,
    stopped: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RelinkRequest {
    expected_owner_pubkey_hex: String,
    agent_pubkeys: Vec<String>,
    session: String,
    server: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct RelinkResult {
    pubkey: String,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<&'static str>,
}

fn cli_session(
    host: &FederatedIdentity,
    server: Option<&str>,
    revision: Option<&str>,
) -> Result<FederatedIdentity, String> {
    let target = host.server_for_command(None, server)?;
    let state = target.snapshot();
    if state.status != Status::SignedIn
        || state.device_bound
        || revision.is_some_and(|revision| revision != state.revision)
    {
        return Err("Your sign-in changed; start again".into());
    }
    Ok(target)
}

#[tauri::command]
pub(crate) async fn federated_identity_relink_candidates(
    host: tauri::State<'_, FederatedIdentity>,
    agents: tauri::State<'_, AppAgentHost>,
    identity: tauri::State<'_, IdentityHost>,
    expected_owner_pubkey_hex: String,
    server: Option<String>,
) -> Result<Vec<Candidate>, String> {
    if identity.viewer().await? != expected_owner_pubkey_hex {
        return Err("The identity on this device changed".into());
    }
    let target = cli_session(&host, server.as_deref(), None)?;
    let snapshot = target.snapshot();
    let id = snapshot
        .authority
        .as_ref()
        .ok_or("Sign-in server unavailable")?
        .id
        .as_str();
    let rows = agents
        .identity_relink_candidates(&expected_owner_pubkey_hex, id, &snapshot.revision)
        .await?;
    cli_session(&host, server.as_deref(), Some(&snapshot.revision))?;
    Ok(rows
        .into_iter()
        .map(|(row, stopped)| Candidate {
            pubkey: row.pubkey,
            name: row.name,
            stopped,
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn federated_identity_relink_agents(
    host: tauri::State<'_, FederatedIdentity>,
    agents: tauri::State<'_, AppAgentHost>,
    identity: tauri::State<'_, IdentityHost>,
    request: RelinkRequest,
) -> Result<Vec<RelinkResult>, String> {
    let RelinkRequest {
        expected_owner_pubkey_hex,
        agent_pubkeys,
        session,
        server,
    } = request;
    if agent_pubkeys.is_empty()
        || agent_pubkeys.len() > 100
        || agent_pubkeys
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != agent_pubkeys.len()
    {
        return Err("Choose local agents from the current list".into());
    }
    if identity.viewer().await? != expected_owner_pubkey_hex {
        return Err("The identity on this device changed".into());
    }
    let target = cli_session(&host, server.as_deref(), Some(&session))?;
    let snapshot = target.snapshot();
    let id = snapshot
        .authority
        .as_ref()
        .ok_or("Sign-in server unavailable")?
        .id
        .as_str();
    // Re-read native custody, never trust UI-supplied names, rows, owners or relays.
    let rows = agents
        .identity_relink_candidates(&expected_owner_pubkey_hex, id, &session)
        .await?;
    let selected: Vec<_> = agent_pubkeys
        .iter()
        .map(|key| {
            rows.iter()
                .find(|(row, _)| row.pubkey == *key)
                .map(|(row, _)| row.clone())
                .ok_or("A selected local agent changed; check the list again".to_owned())
        })
        .collect::<Result<_, _>>()?;
    let mut results = Vec::new();
    for row in selected {
        if identity.viewer().await? != expected_owner_pubkey_hex {
            return Err("The identity on this device changed".into());
        }
        cli_session(&host, server.as_deref(), Some(&session))?;
        let pubkey = row.pubkey.clone();
        // The issuer's agent-grant exchange consumes the live consent for this
        // owner/agent/session and latest repair. No local flag can grant authority.
        let (outcome, message) = match agents.relink_identity_agent(row, id, &session).await {
            Ok(()) => ("enrolled", None),
            Err(failure) => (failure.outcome(), Some(failure.message())),
        };
        results.push(RelinkResult {
            pubkey,
            outcome,
            message,
        });
    }
    cli_session(&host, server.as_deref(), Some(&session))?;
    Ok(results)
}
