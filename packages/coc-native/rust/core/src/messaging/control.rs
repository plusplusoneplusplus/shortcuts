//! Which bridge controls a conversation (`metadata.botControl`).

use crate::connector::js::is_js_whitespace;

/// A bridge's fixed identity. Account, sender and routing data never go into
/// the saved metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Controller {
    pub source: &'static str,
    pub key: &'static str,
    pub label: &'static str,
    thread_host: &'static str,
}

const CONTROLLERS: [Controller; 2] = [
    Controller {
        source: "teams",
        key: "teams-bridge",
        label: "Teams bridge",
        thread_host: "teams.microsoft.com",
    },
    Controller {
        source: "whatsapp",
        key: "whatsapp-bridge",
        label: "WhatsApp bridge",
        thread_host: "web.whatsapp.com",
    },
];

/// The controller of a bridge.
pub fn controller(source: &str) -> Option<Controller> {
    CONTROLLERS.into_iter().find(|controller| controller.source == source)
}

/// Saved control metadata as read; a value that is not a string is `None`.
#[derive(Clone, Debug, Default)]
pub struct Claim {
    /// Every key present.
    pub keys: Vec<String>,
    pub state: Option<String>,
    pub source: Option<String>,
    pub controller_key: Option<String>,
    pub controller_label: Option<String>,
    /// Whether a thread URL is set at all.
    pub has_thread_url: bool,
    pub thread_url: Option<String>,
}

/// The controller a claim names, or why it is invalid. A thread URL still
/// needs the owning workspace's authorization.
pub fn validate(claim: &Claim) -> Result<Controller, &'static str> {
    const KEYS: [&str; 5] =
        ["state", "source", "controllerKey", "controllerLabel", "externalThreadUrl"];
    const INVALID: &str = "Invalid bot control metadata";
    let has = |name: &str| claim.keys.iter().any(|key| key == name);
    if claim.state.as_deref() != Some("active")
        || !KEYS[..4].iter().all(|key| has(key))
        || claim.keys.iter().any(|key| !KEYS.contains(&key.as_str()))
    {
        return Err(INVALID);
    }
    let controller = claim.source.as_deref().and_then(controller).ok_or(INVALID)?;
    if claim.controller_key.as_deref() != Some(controller.key)
        || claim.controller_label.as_deref() != Some(controller.label)
    {
        return Err("Invalid bot control controller identity");
    }
    if claim.has_thread_url
        && !claim.thread_url.as_deref().is_some_and(|url| is_thread_url(url, controller))
    {
        return Err("Invalid bot control thread URL");
    }
    Ok(controller)
}

fn is_thread_url(text: &str, controller: Controller) -> bool {
    if text.encode_utf16().count() > 2048
        || text.contains(|c: char| c == '\\' || is_js_whitespace(c))
    {
        return false;
    }
    url::Url::parse(text).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some(controller.thread_host)
            && url.username().is_empty()
            && url.password().unwrap_or_default().is_empty()
            && url.port().is_none()
            && url.fragment().unwrap_or_default().is_empty()
    })
}
