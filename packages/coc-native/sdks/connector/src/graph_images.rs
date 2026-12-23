//! Which images a Graph channel message carries, as the Graph URLs to fetch.
//! Only IDs from the message's own hosted-content path and SharePoint file
//! references are accepted; a user-supplied URL is never requested as given.

use crate::graph_request::enc;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
#[cfg(feature = "napi")]
use napi_derive::napi;
use percent_encoding::percent_decode_str;
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

const GRAPH_ORIGIN: &str = "https://graph.microsoft.com";
const IMAGE_EXTENSIONS: [&str; 15] = [
    ".png", ".jpg", ".jpeg", ".jpe", ".jfif", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
    ".heic", ".heif", ".tif", ".tiff",
];

fn entity_char(body: &str) -> Option<Option<char>> {
    // Some(Some(c)): decoded, Some(None): code point too large or not a scalar: keep the text.
    let lower = body.to_ascii_lowercase();
    let simple = match lower.as_str() {
        "amp" => Some('&'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some(' '),
        "lt" => Some('<'),
        "gt" => Some('>'),
        _ => None,
    };
    if simple.is_some() {
        return Some(simple);
    }
    let digits = lower.strip_prefix('#')?;
    let (digits, radix) = match digits.strip_prefix('x') {
        Some(hex) => (hex, 16),
        None => (digits, 10),
    };
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return None;
    }
    let code = u32::from_str_radix(digits, radix).unwrap_or(u32::MAX);
    Some(char::from_u32(code))
}

/// `&amp; &quot; &apos; &nbsp; &lt; &gt;` and numeric references.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_decode_html_entities(value: String) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value.as_str();
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let tail = &rest[start + 1..];
        let decoded = tail
            .find(';')
            .filter(|end| *end <= 12)
            .and_then(|end| entity_char(&tail[..end]).map(|c| (end, c)));
        match decoded {
            Some((end, Some(c))) => {
                out.push(c);
                rest = &tail[end + 1..];
            }
            Some((end, None)) => {
                out.push_str(&rest[start..start + end + 2]);
                rest = &tail[end + 1..];
            }
            None => {
                out.push('&');
                rest = tail;
            }
        }
    }
    out.push_str(rest);
    out
}

fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// First `name = value` attribute of a tag; quoted or bare value.
fn attribute(tag: &str, name: &str) -> Option<String> {
    let chars: Vec<char> = tag.chars().collect();
    let name: Vec<char> = name.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        if !is_space(*c) {
            continue;
        }
        let mut j = i + 1;
        if j + name.len() > chars.len()
            || !chars[j..j + name.len()]
                .iter()
                .zip(&name)
                .all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            continue;
        }
        j += name.len();
        while chars.get(j).is_some_and(|c| is_space(*c)) {
            j += 1;
        }
        if chars.get(j) != Some(&'=') {
            continue;
        }
        j += 1;
        while chars.get(j).is_some_and(|c| is_space(*c)) {
            j += 1;
        }
        let value: Option<String> = match chars.get(j) {
            Some(q @ ('"' | '\'')) => chars[j + 1..]
                .iter()
                .position(|c| c == q)
                .map(|end| chars[j + 1..j + 1 + end].iter().collect()),
            Some(_) => {
                let bare: String = chars[j..]
                    .iter()
                    .take_while(|c| !is_space(**c) && **c != '>')
                    .collect();
                (!bare.is_empty()).then_some(bare)
            }
            None => None,
        };
        if let Some(value) = value {
            return Some(graph_decode_html_entities(value));
        }
    }
    None
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn decode(segment: &str) -> Option<String> {
    percent_decode_str(segment)
        .decode_utf8()
        .ok()
        .map(|s| s.into_owned())
}

/// The ID of a hosted image of this message, never a URL to fetch.
fn hosted_content_id(source: Option<&str>, message_path: &str) -> Option<String> {
    let source = source.filter(|s| !s.is_empty() && utf16_len(s) <= 8192)?;
    let base = Url::parse(&format!("{GRAPH_ORIGIN}/v1.0{message_path}/body/")).ok()?;
    let url = base.join(source).ok()?;
    if url.origin() != Url::parse(GRAPH_ORIGIN).ok()?.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
    {
        return None;
    }
    let parts: Vec<String> = url.path().split('/').map(decode).collect::<Option<_>>()?;
    let expected: Vec<String> = format!("{message_path}/hostedContents")
        .split('/')
        .map(decode)
        .collect::<Option<_>>()?;
    if !matches!(parts.get(1).map(String::as_str), Some("v1.0" | "beta"))
        || parts.last().map(String::as_str) != Some("$value")
        || parts.len() != expected.len() + 3
        || expected
            .iter()
            .skip(1)
            .enumerate()
            .any(|(i, part)| &parts[i + 2] != part)
    {
        return None;
    }
    let id = &parts[parts.len() - 2];
    (!id.is_empty() && id != "." && id != ".." && utf16_len(id) <= 4096).then(|| id.clone())
}

fn sharepoint_host(host: &str) -> bool {
    let Some(prefix) = host
        .to_ascii_lowercase()
        .strip_suffix(".sharepoint.com")
        .map(str::to_owned)
    else {
        return false;
    };
    let mut chars = prefix.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A SharePoint file reference as a Graph `contentStream` URL.
fn file_content_url(source: Option<&str>) -> Option<String> {
    let source = source.filter(|s| !s.is_empty() && utf16_len(s) <= 8192)?;
    let url = Url::parse(source).ok()?;
    if url.scheme() != "https"
        || !url.host_str().is_some_and(sharepoint_host)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some_and(|f| !f.is_empty())
    {
        return None;
    }
    let share_id = format!("u!{}", URL_SAFE_NO_PAD.encode(url.as_str()));
    Some(format!(
        "{GRAPH_ORIGIN}/beta/shares/{share_id}/driveItem/contentStream"
    ))
}

fn has_image_extension(name: &str) -> bool {
    let lower = name.to_lowercase();
    IMAGE_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

fn is_image_reference(name: Option<&str>, source: Option<&str>) -> bool {
    if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        return has_image_extension(name);
    }
    source
        .and_then(|s| Url::parse(s).ok())
        .and_then(|url| decode(url.path()))
        .is_some_and(|path| has_image_extension(&path))
}

fn string_field<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, ()> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(()),
    }
}

fn hosted_url(message_path: &str, id: &str) -> String {
    format!(
        "{GRAPH_ORIGIN}/v1.0{message_path}/hostedContents/{}/$value",
        enc(id)
    )
}

/// One entry per image, in order: the Graph URL to fetch, or `None` for an
/// image that cannot be fetched (it fails when downloaded). Duplicates of a
/// fetchable image are dropped. `attachments_json` is absent for `undefined`.
#[cfg_attr(feature = "napi", napi)]
pub fn graph_channel_image_urls(
    html: String,
    team_id: String,
    channel_id: String,
    message_id: String,
    root_id: Option<String>,
    attachments_json: Option<String>,
) -> Vec<Option<String>> {
    let root = root_id.filter(|r| !r.is_empty());
    let mut path = format!(
        "/teams/{}/channels/{}/messages/{}",
        enc(&team_id),
        enc(&channel_id),
        enc(root.as_deref().unwrap_or(&message_id))
    );
    if root.is_some() {
        path.push_str(&format!("/replies/{}", enc(&message_id)));
    }
    let mut images: Vec<Option<String>> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |url: Option<String>, images: &mut Vec<Option<String>>| {
        if let Some(url) = &url {
            if !seen.insert(url.clone()) {
                return;
            }
        }
        images.push(url);
    };

    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find("<img") {
        let start = from + found;
        let after = start + 4;
        let boundary = lower[after..]
            .chars()
            .next()
            .is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
        let Some(end) = lower[after..].find('>').filter(|_| boundary) else {
            if boundary {
                break;
            }
            from = after;
            continue;
        };
        let tag = &html[start..after + end + 1];
        from = after + end + 1;
        // Teams emoji are text decoration, not user image attachments.
        if attribute(tag, "itemtype").as_deref() == Some("http://schema.skype.com/Emoji") {
            continue;
        }
        let url = hosted_content_id(attribute(tag, "src").as_deref(), &path)
            .map(|id| hosted_url(&path, &id));
        push(url, &mut images);
    }

    let Some(json) = attachments_json else {
        return images;
    };
    let Ok(attachments) = serde_json::from_str::<Value>(&json) else {
        return images;
    };
    if attachments.is_null() {
        return images;
    }
    let Some(list) = attachments.as_array() else {
        images.push(None);
        return images;
    };
    for attachment in list {
        let fields = (
            attachment.get("contentType").and_then(Value::as_str),
            string_field(attachment, "name"),
            string_field(attachment, "contentUrl"),
        );
        let (Some(content_type), Ok(name), Ok(content_url)) = fields else {
            images.push(None);
            continue;
        };
        let kind = content_type.to_lowercase();
        if !kind.starts_with("image/")
            && !(kind == "reference" && is_image_reference(name, content_url))
        {
            continue;
        }
        let url = match hosted_content_id(content_url, &path) {
            Some(id) => Some(hosted_url(&path, &id)),
            None => file_content_url(content_url),
        };
        push(url, &mut images);
    }
    images
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOSTED: &str =
        "https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/m/hostedContents/ID1/$value";

    fn urls(html: &str, attachments: Option<&str>) -> Vec<Option<String>> {
        graph_channel_image_urls(
            html.into(),
            "t".into(),
            "c".into(),
            "m".into(),
            None,
            attachments.map(Into::into),
        )
    }

    #[test]
    fn decodes_entities() {
        assert_eq!(
            graph_decode_html_entities(
                "a &amp; b &LT;&#65;&#x42;&nbsp;&bogus; &#1114112; &".into()
            ),
            "a & b <AB &bogus; &#1114112; &"
        );
    }

    #[test]
    fn reads_hosted_images_and_dedupes() {
        let img = format!("<img src=\"{HOSTED}\"><IMG SRC='{HOSTED}'>");
        assert_eq!(urls(&img, None), vec![Some(HOSTED.to_string())]);
        assert_eq!(
            urls("<img src=\"hostedContents/ID2/$value\">", None).len(),
            1
        );
    }

    #[test]
    fn refuses_foreign_images_without_fetching_them() {
        let other = "<img src=\"https://evil.test/x.png\"><img><img src=\"https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/other/hostedContents/ID1/$value\">";
        assert_eq!(urls(other, None), vec![None, None, None]);
        assert!(urls(
            "<imgx src=\"a\"><img itemtype=\"http://schema.skype.com/Emoji\" src=\"a\">",
            None
        )
        .is_empty());
    }

    #[test]
    fn attachments() {
        let share = urls(
            "",
            Some(
                r#"[{"contentType":"reference","name":"a.PNG","contentUrl":"https://x.sharepoint.com/f/a.png"}]"#,
            ),
        );
        assert!(share[0]
            .as_ref()
            .unwrap()
            .starts_with("https://graph.microsoft.com/beta/shares/u!"));
        assert!(urls("", Some(r#"[{"contentType":"reference","name":"a.txt","contentUrl":"https://x.sharepoint.com/a.txt"}]"#)).is_empty());
        assert_eq!(
            urls(
                "",
                Some(r#"[{"contentType":"image/png","contentUrl":"https://evil.test/a.png"}]"#)
            ),
            vec![None]
        );
        assert_eq!(urls("", Some(r#"[{"contentType":5}]"#)), vec![None]);
        assert_eq!(urls("", Some(r#"{}"#)), vec![None]);
        assert!(urls("", Some("null")).is_empty());
        assert_eq!(
            urls(
                "",
                Some(&format!(
                    r#"[{{"contentType":"image/png","contentUrl":"{HOSTED}"}}]"#
                ))
            ),
            vec![Some(HOSTED.to_string())]
        );
    }

    #[test]
    fn replies_use_the_reply_path() {
        let got = graph_channel_image_urls(
            "<img src=\"https://graph.microsoft.com/beta/teams/t/channels/c/messages/r/replies/m/hostedContents/I/$value\">".into(),
            "t".into(), "c".into(), "m".into(), Some("r".into()), None,
        );
        assert_eq!(got, vec![Some("https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/r/replies/m/hostedContents/I/$value".to_string())]);
    }
}
