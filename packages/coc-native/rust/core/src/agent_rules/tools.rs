//! What a CoC tool returned, as an MCP `CallToolResult`
//! (`llm-tools/coc-tool-runtime.ts`).

use super::text;
use crate::ralph::json::Js;
use crate::tool_result::is_base64;

/// A `ToolResultObject` (`textResultForLlm` and `resultType`) with its inline
/// images; nothing for any other value.
pub fn result(value: &Js) -> Js {
    let (answer, kind) = (value.prop("textResultForLlm"), value.prop("resultType"));
    let (Some(answer), Some(kind)) = (text(&answer), text(&kind)) else { return Js::Undef };
    let mut content = vec![text_block(answer)];
    match value.prop("binaryResultsForLlm") {
        Js::Undef => {}
        Js::Arr(binaries) => {
            for binary in binaries {
                if text(&binary.prop("type")) != Some("image") {
                    return error("Unsupported binary tool result type");
                }
                let (data, mime_type) = (binary.prop("data"), binary.prop("mimeType"));
                let valid = text(&data).is_some_and(is_base64)
                    && text(&mime_type).is_some_and(|mime| mime.starts_with("image/"));
                if !valid {
                    return error("Invalid binary tool image");
                }
                content.push(Js::obj(vec![
                    ("type", Js::str("image")),
                    ("data", data),
                    ("mimeType", mime_type),
                ]));
            }
        }
        _ => return error("Invalid binary tool results"),
    }
    let failed = matches!(kind, "failure" | "rejected" | "denied" | "timeout")
        || text(&value.prop("error")).is_some();
    Js::obj(vec![("content", Js::Arr(content)), ("isError", Js::Bool(failed))])
}

fn error(message: &str) -> Js {
    let content = Js::Arr(vec![text_block(message)]);
    Js::obj(vec![("content", content), ("isError", Js::Bool(true))])
}

fn text_block(text: &str) -> Js {
    Js::obj(vec![("type", Js::str("text")), ("text", Js::str(text))])
}
