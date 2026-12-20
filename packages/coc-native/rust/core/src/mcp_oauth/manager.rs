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

#[cfg(test)]
mod tests {
    use super::*;

    fn input(id: &str, process: &str, workspace: &str) -> RegisterMcpOAuthInput {
        RegisterMcpOAuthInput {
            request_id: Some(id.into()),
            server_name: "server".into(),
            server_url: "https://example.com".into(),
            process_id: Some(process.into()),
            workspace_id: Some(workspace.into()),
            original_message: Some("message".into()),
            original_turn_index: Some(3.0),
            ..Default::default()
        }
    }

    #[test]
    fn reregistration_retains_optional_fields_and_resets_status() {
        let mut manager = McpOauthManager::new(Some(10_000.0), 0.0);
        manager.add_pending(input("a", "p", "w"), 100.0);
        manager.resolve("a", PendingMcpOAuthStatus::Failed, Some("denied".into()), 200.0);
        let entry = manager.add_pending(
            RegisterMcpOAuthInput {
                request_id: Some("a".into()),
                server_name: "new".into(),
                server_url: "url".into(),
                ..Default::default()
            },
            300.0,
        );
        assert_eq!((entry.created_at, entry.updated_at), (100.0, 300.0));
        assert_eq!(entry.status, PendingMcpOAuthStatus::Pending);
        assert_eq!(entry.error, None);
        assert_eq!(entry.process_id.as_deref(), Some("p"));
        assert_eq!(entry.workspace_id.as_deref(), Some("w"));
        assert_eq!(entry.original_message.as_deref(), Some("message"));
        assert_eq!(entry.original_turn_index, Some(3.0));
    }

    #[test]
    fn filters_resolves_removes_and_expires_entries() {
        let mut manager = McpOauthManager::new(Some(1000.0), 0.0);
        manager.add_pending(input("a", "p1", "w"), 0.0);
        manager.add_pending(input("b", "p2", "w"), 100.0);
        let failed = manager
            .resolve("b", PendingMcpOAuthStatus::Failed, Some("denied".into()), 200.0)
            .unwrap();
        assert_eq!(failed.error.as_deref(), Some("denied"));
        assert_eq!(
            manager.list_pending(Some(PendingMcpOAuthStatus::Failed), Some("p2"), Some("w"), 200.0)
                [0]
            .id,
            "b"
        );
        assert!(manager
            .list_pending(Some(PendingMcpOAuthStatus::Pending), Some("p2"), None, 200.0)
            .is_empty());
        assert_eq!(manager.list_pending(None, None, Some("w"), 1000.0).len(), 2);
        assert!(manager.get_pending("a", 1001.0).is_none());
        assert!(manager.remove("b"));
        assert!(!manager.remove("b"));
        assert!(manager
            .resolve("missing", PendingMcpOAuthStatus::Completed, None, 1001.0)
            .is_none());
        manager.add_pending(input("c", "p", "w"), 1001.0);
        manager.clear();
        assert!(manager.list_pending(None, None, None, 1001.0).is_empty());
    }

    #[test]
    fn generates_id_when_missing() {
        let mut manager = McpOauthManager::new(None, 0.0);
        let entry = manager.add_pending(
            RegisterMcpOAuthInput {
                server_name: "s".into(),
                server_url: "u".into(),
                ..Default::default()
            },
            0.0,
        );
        assert!(uuid::Uuid::parse_str(&entry.id).is_ok());
    }
}
