//! Azure DevOps accounts come from the Azure CLI: CoC lists the accounts `az`
//! already holds and asks it for tokens per account, but never stores tokens.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::providers::ProviderError;

/// Runs `az` with arguments and returns stdout; fails on a non-zero exit.
pub type AzRunner = Arc<
    dyn Fn(Vec<String>) -> Pin<Box<dyn Future<Output = Result<String, ProviderError>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AzureCliAccount {
    /// User principal name.
    pub upn: String,
    pub tenant: String,
    /// Subscription entry (or tenant-level entry) to ask tokens with.
    pub subscription: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The entry `az account set` currently points at.
    pub is_active: bool,
}

/// Parse `az account list --all --output json` into one entry per user +
/// tenant. Service principals and managed identities are skipped.
pub fn parse_az_account_list(stdout: &str) -> Vec<AzureCliAccount> {
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(stdout) else {
        return Vec::new();
    };
    let mut order: Vec<String> = Vec::new();
    let mut by_key: std::collections::HashMap<String, AzureCliAccount> = Default::default();
    for raw in &entries {
        let user = raw.get("user");
        if user.and_then(|u| u.get("type")).and_then(Value::as_str) != Some("user") {
            continue;
        }
        let (Some(name), Some(tenant), Some(id)) = (
            user.and_then(|u| u.get("name")).and_then(Value::as_str),
            raw.get("tenantId").and_then(Value::as_str),
            raw.get("id").and_then(Value::as_str),
        ) else {
            continue;
        };
        let key = format!("{}|{}", name.to_lowercase(), tenant.to_lowercase());
        let is_active = raw.get("isDefault") == Some(&Value::Bool(true));
        let existing = by_key.get(&key);
        if existing.is_some() && !is_active {
            continue;
        }
        let account = AzureCliAccount {
            upn: name.to_string(),
            tenant: tenant.to_string(),
            subscription: id.to_string(),
            label: raw.get("name").and_then(Value::as_str).map(str::to_string),
            is_active: is_active || existing.is_some_and(|e| e.is_active),
        };
        if existing.is_none() {
            order.push(key.clone());
        }
        by_key.insert(key, account);
    }
    order.into_iter().filter_map(|key| by_key.remove(&key)).collect()
}

pub async fn list_azure_cli_accounts(
    run: &AzRunner,
) -> Result<Vec<AzureCliAccount>, ProviderError> {
    let args = ["account", "list", "--all", "--output", "json"].map(String::from).to_vec();
    Ok(parse_az_account_list(&run(args).await?))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AzDeviceCode {
    pub verification_uri: String,
    pub user_code: String,
}

/// Pull the device code out of `az login --use-device-code` output.
pub fn parse_az_device_code_message(text: &str) -> Option<AzDeviceCode> {
    let re =
        Regex::new(r"(?i)(https://\S*devicelogin\S*)\s+and enter the code\s+([A-Z0-9-]+)").ok()?;
    let m = re.captures(text)?;
    let uri = &m[1];
    let uri = uri.strip_suffix(['.', ',']).unwrap_or(uri);
    Some(AzDeviceCode { verification_uri: uri.to_string(), user_code: m[2].to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn list() -> Value {
        json!([
            { "id": "sub-1", "tenantId": "T1", "name": "Dev", "isDefault": false, "user": { "name": "alice@contoso.test", "type": "user" } },
            { "id": "sub-2", "tenantId": "T1", "name": "Prod", "isDefault": true, "user": { "name": "Alice@contoso.test", "type": "user" } },
            { "id": "T2", "tenantId": "T2", "name": "N/A(tenant level account)", "isDefault": false, "user": { "name": "bob@fabrikam.test", "type": "user" } },
            { "id": "sub-3", "tenantId": "T1", "name": "SP", "isDefault": false, "user": { "name": "app-id", "type": "servicePrincipal" } },
        ])
    }

    #[test]
    fn keeps_one_entry_per_user_and_tenant_preferring_active() {
        let got = parse_az_account_list(&list().to_string());
        assert_eq!(
            got,
            vec![
                AzureCliAccount {
                    upn: "Alice@contoso.test".into(),
                    tenant: "T1".into(),
                    subscription: "sub-2".into(),
                    label: Some("Prod".into()),
                    is_active: true
                },
                AzureCliAccount {
                    upn: "bob@fabrikam.test".into(),
                    tenant: "T2".into(),
                    subscription: "T2".into(),
                    label: Some("N/A(tenant level account)".into()),
                    is_active: false
                },
            ]
        );
    }

    #[test]
    fn tolerates_bad_output() {
        assert!(parse_az_account_list("not json").is_empty());
        assert!(parse_az_account_list("{}").is_empty());
    }

    #[tokio::test]
    async fn runs_az_account_list_all() {
        let calls = Arc::new(parking_lot::Mutex::new(Vec::<Vec<String>>::new()));
        let seen = calls.clone();
        let run: AzRunner = Arc::new(move |args| {
            seen.lock().push(args);
            Box::pin(async { Ok("[]".to_string()) })
        });
        list_azure_cli_accounts(&run).await.unwrap();
        assert_eq!(*calls.lock(), vec![vec!["account", "list", "--all", "--output", "json"]]);
    }

    #[test]
    fn reads_device_code() {
        let text = "WARNING: To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD12345 to authenticate.";
        assert_eq!(
            parse_az_device_code_message(text),
            Some(AzDeviceCode {
                verification_uri: "https://microsoft.com/devicelogin".into(),
                user_code: "ABCD12345".into()
            })
        );
        assert_eq!(parse_az_device_code_message("nothing here"), None);
    }
}
