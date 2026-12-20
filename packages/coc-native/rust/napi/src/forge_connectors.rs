use coc_native_core::forge_connectors;
use napi_derive::napi;

/// `{"port":n,"publicUrl":s?}` or `{"error":code,"message":text}`.
#[napi]
pub fn forge_connectors_parse_http_port_info(output: String) -> String {
    match forge_connectors::parse_http_port_info(&output) {
        Ok((port, url)) => {
            let port = if port < 9.0e15 {
                serde_json::json!(port as u64)
            } else {
                serde_json::json!(port)
            };
            serde_json::json!({ "port": port, "publicUrl": url }).to_string()
        }
        Err((code, message)) => {
            serde_json::json!({ "error": code, "message": message }).to_string()
        }
    }
}

#[napi]
pub fn forge_connectors_parse_forwarded_port(output: String, host_port: f64) -> Option<u32> {
    forge_connectors::parse_forwarded_port(&output, host_port)
}

#[napi]
pub fn forge_connectors_classify_command_error(
    code: Option<String>,
    message: String,
    stdout: String,
    stderr: String,
) -> String {
    forge_connectors::classify_command_error(code.as_deref(), &message, &stdout, &stderr)
}

#[napi]
pub fn forge_connectors_last_stderr_line(text: String) -> Option<String> {
    forge_connectors::last_stderr_line(&text)
}

#[napi]
pub fn forge_connectors_is_permanent_ssh_error(text: String) -> bool {
    forge_connectors::is_permanent_ssh_error(&text)
}

#[napi]
pub fn forge_connectors_format_delay(ms: f64) -> String {
    forge_connectors::format_delay(ms)
}
