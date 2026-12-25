//! The sign-in to the Microsoft Teams MCP server, with the account the user
//! picks on Microsoft's page. For `node` it is coc's
//! `server/messaging/teams-oauth-flow.ts`.
//!
//! One runs at a time. It is in the list from when its page is known, and
//! ends there as done or as failed; [`McpSignIns::teams_waits`] is false from
//! that same moment. No other account is ever tried. A token goes from
//! auth-sdk's store to the Teams server alone.

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use auth::microsoft::Dependencies;
use auth::{AuthError, ErrorCode as AuthCode, Secret};
use coc_native_core::mcp_oauth::{PendingMcpOAuthStatus as Status, RegisterMcpOAuthInput};
use coc_native_core::providers::token::resolve_path;
use tokio_util::sync::CancellationToken;

use super::McpSignIns;
use crate::teams_sign_in::browser::BrowserSignIn;
use crate::teams_sign_in::TeamsSignIn;

/// The MCP server CoC signs in to itself.
pub const TEAMS: &str = "Microsoft Teams";

/// The sign-in that waits for the user.
struct Active {
    id: String,
    stop: CancellationToken,
}

#[derive(Default)]
pub(super) struct Teams {
    active: Mutex<Option<Active>>,
    /// Held until a sign-in took back what it stored, also after it was
    /// cancelled.
    turn: Arc<tokio::sync::Mutex<()>>,
    /// auth-sdk's network and credential store in tests.
    network: Option<Arc<Dependencies>>,
}

impl Teams {
    pub(super) fn new(network: Option<Arc<Dependencies>>) -> Self {
        Self { network, ..Self::default() }
    }

    fn active(&self) -> MutexGuard<'_, Option<Active>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A sign-in that started.
pub struct Begun {
    pub id: String,
    /// Microsoft's page.
    pub address: String,
}

impl McpSignIns {
    /// A working token of the account for the Teams server at `url`.
    pub async fn teams_token(&self, data_dir: &Path, url: &str) -> Result<Secret, AuthError> {
        let sign_in = TeamsSignIn::mcp(Path::new(&resolve_path(data_dir)), url)?;
        let account = sign_in.account()?;
        let token = sign_in.token(&account, false, self.teams.network.as_ref()).await?;
        Ok(token.access_token)
    }

    /// Whether an account is connected for the Teams server at `url`.
    pub fn teams_account(&self, data_dir: &Path, url: &str) -> Result<(), AuthError> {
        TeamsSignIn::mcp(Path::new(&resolve_path(data_dir)), url)?.account().map(drop)
    }

    /// Starts a sign-in to the server at `url` for `repo`; an error is for the
    /// user.
    pub async fn start_teams(
        &self,
        data_dir: &Path,
        url: &str,
        repo: Option<String>,
    ) -> Result<Begun, String> {
        let code = |error: AuthError| format!("{:?}", error.code);
        let sign_in = TeamsSignIn::mcp(Path::new(&resolve_path(data_dir)), url).map_err(code)?;
        let (id, stop) = (uuid::Uuid::new_v4().to_string(), CancellationToken::new());
        {
            let mut active = self.teams.active();
            if active.is_some() {
                return Err("A sign-in to Microsoft Teams is already in progress".into());
            }
            *active = Some(Active { id: id.clone(), stop: stop.clone() });
        }
        // One that was cancelled may still be taking back what it stored.
        let turn = self.teams.turn.clone().lock_owned().await;
        let begun = tokio::select! {
            begun = BrowserSignIn::begin(sign_in, self.teams.network.clone()) => begun,
            () = stop.cancelled() => Err(AuthError::new(AuthCode::Cancelled)),
        };
        let begun = match begun {
            Ok(begun) => begun,
            Err(error) => {
                self.end_teams(&id, None);
                return Err(code(error));
            }
        };
        let address = begun.address.clone();
        self.add(RegisterMcpOAuthInput {
            request_id: Some(id.clone()),
            server_name: TEAMS.into(),
            server_url: url.into(),
            authorization_url: Some(address.clone()),
            workspace_id: repo,
            ..Default::default()
        });
        let (all, of) = (self.clone(), id.clone());
        tokio::spawn(async move {
            let done = begun.finish(&stop).await;
            all.end_teams(&of, Some(done.map(drop)));
            drop(turn);
        });
        Ok(Begun { id, address })
    }

    /// Ends the sign-in `id`, unless it was cancelled before; `done` says how,
    /// for the list.
    fn end_teams(&self, id: &str, done: Option<Result<(), AuthError>>) {
        let mut active = self.teams.active();
        if active.take_if(|active| active.id == id).is_none() {
            return;
        }
        match done {
            // Whoever finished the request already said more about it.
            Some(Ok(())) if self.get(id).is_some_and(|of| of.status == Status::Pending) => {
                self.resolve(id, Status::Completed, None);
            }
            Some(Err(error)) => {
                self.resolve(id, Status::Failed, Some(format!("{:?}", error.code)));
            }
            _ => {}
        }
    }

    /// Cancels the sign-in `id`, if it is the one that runs.
    pub fn cancel_teams(&self, id: &str) {
        let ended = self.teams.active().take_if(|active| active.id == id);
        if let Some(active) = ended {
            active.stop.cancel();
            let why = "Microsoft sign-in was interrupted".to_owned();
            self.resolve(id, Status::Failed, Some(why));
        }
    }

    pub fn teams_waits(&self, id: &str) -> bool {
        self.teams.active().as_ref().is_some_and(|active| active.id == id)
    }

    /// Cancels whichever runs.
    pub(super) fn stop_teams(&self) {
        if let Some(active) = self.teams.active().take() {
            active.stop.cancel();
        }
    }
}
