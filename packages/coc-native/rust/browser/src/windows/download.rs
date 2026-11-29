#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
pub use coc_browser_common::downloads::*;

/// The desktop main process supplies the native dialog's path, never a page or renderer.
pub fn allowed_destination(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 32_000
        || value
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '<' | '>' | '"' | '|' | '?' | '*'))
        || value.starts_with(r"\\.\")
        || value.starts_with(r"\\?\")
    {
        return false;
    }
    let bytes = value.as_bytes();
    let tail = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
    {
        &value[3..]
    } else if let Some(unc) = value.strip_prefix(r"\\") {
        let mut parts = unc.splitn(3, '\\');
        let (Some(server), Some(share), Some(tail)) = (parts.next(), parts.next(), parts.next())
        else {
            return false;
        };
        if !valid_component(server) || !valid_component(share) {
            return false;
        }
        tail
    } else {
        return false;
    };
    !tail.is_empty() && tail.split('\\').all(valid_component)
}

fn valid_component(value: &str) -> bool {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.ends_with(['.', ' '])
        || value.contains(':')
    {
        return false;
    }
    let stem = value.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
        && !["COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³"].contains(&stem.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialog_destinations_are_strict_windows_absolute_paths() {
        for path in [r"C:\Downloads\file.zip", r"z:\file", r"\\server\share\dir\file.zip"] {
            assert!(allowed_destination(path), "{path}");
        }
        for path in [
            r"C:file",
            r"\file",
            "file",
            r"C:\",
            r"\\server\share",
            r"\\?\C:\file",
            r"\\.\C:\file",
            r"\??\C:\file",
            r"C:\..\file",
            r"C:\a\.\file",
            r"C:\a\\file",
            r"C:\file:stream",
            r"C:\NUL.txt",
            r"C:\con",
            r"C:\COM1.log",
            r"C:\file.",
            r"C:\file ",
            "C:\\a\0file",
            "C:/a/file",
            r"\\?\UNC\server\share\file",
        ] {
            assert!(!allowed_destination(path), "{path}");
        }
    }

    #[test]
    fn managed_commands_parse_without_exposing_paths_in_progress() {
        for op in ["download-decide", "download-action"] {
            let command: crate::windows::protocol::Command =
                serde_json::from_value(serde_json::json!({
                    "id": 1, "op": op, "viewId": "popup", "downloadId": "opaque",
                    "action": "cancel"
                }))
                .unwrap();
            assert_eq!(command.download_id.as_deref(), Some("opaque"));
        }
        let command: crate::windows::protocol::Command =
            serde_json::from_value(serde_json::json!({
                "id": 2, "op": "download-decide", "viewId": "tab", "downloadId": "opaque",
                "action": "approve", "destination": r"C:\Downloads\file.zip"
            }))
            .unwrap();
        assert!(allowed_destination(command.destination.as_deref().unwrap()));
    }
}
