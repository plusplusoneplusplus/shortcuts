//! Receiver-owned RPC policy, shared with both servers' allowlists.

use std::sync::OnceLock;

use coc_api::v1::PeerEvent;
use serde::Deserialize;

#[derive(Deserialize)]
struct Methods {
    read: Vec<String>,
    write: Vec<String>,
}

fn methods() -> &'static Methods {
    static METHODS: OnceLock<Methods> = OnceLock::new();
    METHODS.get_or_init(|| {
        serde_json::from_str(include_str!("rpc-methods.json")).expect("checked-in peer RPC methods")
    })
}

pub fn allowed(path: &str) -> bool {
    methods().read.iter().chain(&methods().write).any(|method| method == path)
}

/// Queued events keep the proved two-day record, including across epochs.
/// Only a well-formed read request may run again without a record.
pub fn unrecorded_read(event: &PeerEvent) -> bool {
    if event.r#type != "rpc.call" || event.seq != 0 {
        return false;
    }
    #[derive(Deserialize)]
    struct Call {
        path: String,
        #[serde(rename = "body")]
        _body: String,
        #[serde(default)]
        #[serde(rename = "header")]
        _header: serde_json::Map<String, serde_json::Value>,
    }
    let Ok(call) = serde_json::from_str::<Call>(&event.payload_json) else {
        return false;
    };
    methods().read.iter().any(|method| method == &call.path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_receivers_fixed_read_list_can_skip_a_request_record() {
        for path in &methods().read {
            let mut event = PeerEvent {
                r#type: "rpc.call".into(),
                payload_json: serde_json::json!({ "path": path, "body": "" }).to_string(),
                ..Default::default()
            };
            assert!(allowed(path));
            assert!(unrecorded_read(&event), "{path}");
            event.seq = 1;
            assert!(!unrecorded_read(&event));
        }
        for path in methods()
            .write
            .iter()
            .map(String::as_str)
            .chain(["/coc.v1.ChatService/GetUnknown", "/other/GetChat"])
        {
            let event = PeerEvent {
                r#type: "rpc.call".into(),
                payload_json: serde_json::json!({
                    "path": path, "body": "", "readOnly": true
                })
                .to_string(),
                ..Default::default()
            };
            assert!(!unrecorded_read(&event), "{path}");
        }
        for payload in [
            "{",
            r#"{"path":"/coc.v1.ChatService/GetChat"}"#,
            r#"{"path":"/coc.v1.ChatService/GetChat","body":1}"#,
            r#"{"path":"/coc.v1.ChatService/GetChat","body":"","header":[]}"#,
        ] {
            let event = PeerEvent {
                r#type: "rpc.call".into(),
                payload_json: payload.into(),
                ..Default::default()
            };
            assert!(!unrecorded_read(&event));
        }
        for kind in ["thread.start", "thread.message", "other"] {
            let event = PeerEvent {
                r#type: kind.into(),
                payload_json: serde_json::json!({
                    "path": "/coc.v1.ChatService/GetChat", "body": ""
                })
                .to_string(),
                ..Default::default()
            };
            assert!(!unrecorded_read(&event));
        }
    }
}
