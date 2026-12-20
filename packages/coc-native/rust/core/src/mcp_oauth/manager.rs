use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const DEFAULT_MCP_OAUTH_TTL_MS: f64 = 600_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PendingMcpOAuthStatus {
    Pending,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMcpOAuth {
    pub id: String,
    pub server_name: String,
    pub server_url: String,
    pub authorization_url: Option<String>,
    pub process_id: Option<String>,
    pub workspace_id: Option<String>,
    pub status: PendingMcpOAuthStatus,
    pub created_at: f64,
    pub updated_at: f64,
    pub error: Option<String>,
    pub original_message: Option<String>,
    pub original_turn_index: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterMcpOAuthInput {
    pub request_id: Option<String>,
    pub server_name: String,
    pub server_url: String,
    pub authorization_url: Option<String>,
    pub process_id: Option<String>,
    pub workspace_id: Option<String>,
    pub original_message: Option<String>,
    pub original_turn_index: Option<f64>,
}

pub struct McpOauthManager {
    entries: BTreeMap<String, PendingMcpOAuth>,
    ttl_ms: f64,
    now_ms: f64,
}

impl McpOauthManager {
    pub fn new(ttl_ms: Option<f64>, now_ms: f64) -> Self {
        Self {
            entries: BTreeMap::new(),
            ttl_ms: ttl_ms.unwrap_or(DEFAULT_MCP_OAUTH_TTL_MS),
            now_ms,
        }
    }

    pub fn add_pending(&mut self, input: RegisterMcpOAuthInput, now_ms: f64) -> PendingMcpOAuth {
        self.sweep_expired(now_ms);
        self.now_ms = now_ms;
        let id = input
            .request_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let existing = self.entries.get(&id).cloned();
        let entry = PendingMcpOAuth {
            id: id.clone(),
            server_name: input.server_name,
            server_url: input.server_url,
            authorization_url: input
                .authorization_url
                .or(existing.as_ref().and_then(|e| e.authorization_url.clone())),
            process_id: input.process_id.or(existing.as_ref().and_then(|e| e.process_id.clone())),
            workspace_id: input
                .workspace_id
                .or(existing.as_ref().and_then(|e| e.workspace_id.clone())),
            status: PendingMcpOAuthStatus::Pending,
            created_at: existing.as_ref().map(|e| e.created_at).unwrap_or(now_ms),
            updated_at: now_ms,
            error: None,
            original_message: input
                .original_message
                .or(existing.as_ref().and_then(|e| e.original_message.clone())),
            original_turn_index: input
                .original_turn_index
                .or(existing.as_ref().and_then(|e| e.original_turn_index)),
        };
        self.entries.insert(id, entry.clone());
        entry
    }

    pub fn get_pending(&mut self, id: &str, now_ms: f64) -> Option<PendingMcpOAuth> {
        self.sweep_expired(now_ms);
        self.entries.get(id).cloned()
    }

    pub fn list_pending(
        &mut self,
        status: Option<PendingMcpOAuthStatus>,
        process_id: Option<&str>,
        workspace_id: Option<&str>,
        now_ms: f64,
    ) -> Vec<PendingMcpOAuth> {
        self.sweep_expired(now_ms);
        let mut entries: Vec<_> = self
            .entries
            .values()
            .filter(|entry| status.is_none_or(|status| entry.status == status))
            .filter(|entry| process_id.is_none_or(|id| entry.process_id.as_deref() == Some(id)))
            .filter(|entry| workspace_id.is_none_or(|id| entry.workspace_id.as_deref() == Some(id)))
            .cloned()
            .collect();
        entries.sort_by(|a, b| {
            a.created_at.partial_cmp(&b.created_at).unwrap_or(std::cmp::Ordering::Equal)
        });
        entries
    }

    pub fn resolve(
        &mut self,
        id: &str,
        status: PendingMcpOAuthStatus,
        error: Option<String>,
        now_ms: f64,
    ) -> Option<PendingMcpOAuth> {
        let entry = self.entries.get_mut(id)?;
        entry.status = status;
        entry.updated_at = now_ms;
        if status == PendingMcpOAuthStatus::Failed {
            entry.error = error;
        } else {
            entry.error = None;
        }
        Some(entry.clone())
    }

    pub fn remove(&mut self, id: &str) -> bool {
        self.entries.remove(id).is_some()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn sweep_expired(&mut self, now_ms: f64) {
        let cutoff = now_ms - self.ttl_ms;
        self.entries.retain(|_, entry| entry.updated_at >= cutoff);
        self.now_ms = now_ms;
    }
}
