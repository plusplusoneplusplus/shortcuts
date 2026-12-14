//! Dev Tunnels public URLs.
//!
//! Microsoft Dev Tunnels never puts the tunnel ID into the URL: the host label
//! is a service-assigned code, e.g. `devtunnel create box-coc` →
//! `https://k0n84s8w-4000.usw2.devtunnels.ms`. `devtunnel host` prints the same
//! address as `https://<code>.<cluster>.devtunnels.ms:<port>` and as
//! `https://<code>-<port>.<cluster>.devtunnels.ms`; the canonical form is the
//! second. URLs are parsed with the WHATWG parser (`url`), as `new URL` does.

use std::sync::OnceLock;

use regress::Regex;
use url::Url;

use super::js::{js_trim, number_string, regex, test};

const DEVTUNNELS_HOST_SUFFIX: &str = ".devtunnels.ms";

/// The parts of a persistent tunnel's public web-forwarding URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicUrlParts {
    /// Service-assigned tunnel code (the host label before `-<port>`).
    pub code: String,
    pub port: u32,
    /// Service-assigned cluster (region), e.g. `usw2`.
    pub cluster: String,
}

struct Patterns {
    cluster_label: Regex,
    code_label: Regex,
    labelled: Regex,
    inspect: Regex,
    host_url: Regex,
    port_list_url: Regex,
    trailing_punctuation: Regex,
    host_connections_text: Regex,
    host_connections_json: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        cluster_label: regex(r"^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$", ""),
        code_label: regex(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", ""),
        labelled: regex(r"^(.+)-(\d{1,5})$", ""),
        inspect: regex("-inspect$", ""),
        host_url: regex(r"https:\/\/[^\s,]+devtunnels\.ms[^\s,]*", ""),
        port_list_url: regex(r#"https:\/\/[^\s,"]+devtunnels\.ms[^\s,"]*"#, ""),
        trailing_punctuation: regex(r"[.;)\]]+$", ""),
        host_connections_text: regex(r"host\s*connections?\s*:\s*(\d+)", "i"),
        host_connections_json: regex(r#""hostConnections?(?:Count)?"\s*:\s*(\d+)"#, "i"),
    })
}

fn is_valid_port(port: f64) -> bool {
    super::js::is_integer(port) && port > 0.0 && port <= 65535.0
}

/// `parsed.port` as `new URL` reports it: empty for the scheme's default.
fn url_port(parsed: &Url) -> String {
    parsed.port().map(|port| port.to_string()).unwrap_or_default()
}

fn strip_trailing_punctuation(raw: &str) -> &str {
    match patterns().trailing_punctuation.find(raw) {
        Some(hit) => &raw[..hit.start()],
        None => raw,
    }
}

/// Parse either shape the CLI prints into its parts; `None` for anything
/// else, including the `-inspect` URL, a clusterless host or a non-Dev-Tunnels
/// URL.
pub fn parse_public_url(url: &str) -> Option<PublicUrlParts> {
    let parsed = Url::parse(js_trim(url)).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let hostname = parsed.host_str()?.to_lowercase();
    let labels: Vec<&str> = hostname.strip_suffix(DEVTUNNELS_HOST_SUFFIX)?.split('.').collect();
    let [label, cluster] = labels.as_slice() else { return None };
    let p = patterns();
    if !test(&p.cluster_label, cluster) {
        return None;
    }
    if let Some(hit) = p.labelled.find(label) {
        let code = &label[hit.group(1)?];
        let port: f64 = label[hit.group(2)?].parse().ok()?;
        if !test(&p.code_label, code) || !is_valid_port(port) {
            return None;
        }
        return Some(PublicUrlParts {
            code: code.to_owned(),
            port: port as u32,
            cluster: (*cluster).to_owned(),
        });
    }
    let port = parsed.port().map_or(f64::NAN, f64::from);
    if !test(&p.code_label, label) || test(&p.inspect, label) || !is_valid_port(port) {
        return None;
    }
    Some(PublicUrlParts {
        code: (*label).to_owned(),
        port: port as u32,
        cluster: (*cluster).to_owned(),
    })
}

/// `https://<code>-<port>.<cluster>.devtunnels.ms`.
pub fn format_public_url(parts: &PublicUrlParts) -> String {
    format!("https://{}-{}.{}{DEVTUNNELS_HOST_SUFFIX}", parts.code, parts.port, parts.cluster)
}

/// The canonical form of a Dev Tunnels URL, or `None` when it is not one.
pub fn canonical_public_url(url: &str) -> Option<String> {
    parse_public_url(url).map(|parts| format_public_url(&parts))
}

/// The stable URL for the persistent tunnel on `port`, from a URL it
/// reported earlier: the code and cluster come from `known_url`, the port is
/// swapped in (kept when `port` is `None`).
pub fn derive_public_url(known_url: Option<&str>, port: Option<f64>) -> Option<String> {
    let mut parts = parse_public_url(known_url.filter(|url| !url.is_empty())?)?;
    if let Some(port) = port {
        if !is_valid_port(port) {
            return None;
        }
        parts.port = port as u32;
    }
    Some(format_public_url(&parts))
}

/// True when `url`'s port, or a host label like `…-4000-…`, is `port`.
pub fn url_matches_port(url: &str, port: f64) -> bool {
    let Ok(parsed) = Url::parse(url) else { return false };
    let explicit = url_port(&parsed);
    if !explicit.is_empty() && explicit.parse::<f64>().ok() == Some(port) {
        return true;
    }
    // The port is spliced into the pattern unescaped, as the TypeScript did.
    let Ok(label) = Regex::new(&format!("(^|[-.]){}([-.]|$)", number_string(port))) else {
        return false;
    };
    test(&label, parsed.host_str().unwrap_or_default())
}

/// The public URL for `port` in captured `devtunnel host` output: the
/// canonical form of a URL for that port, else the first URL whose port or
/// label matches, else the first URL. `None` until one appears.
pub fn select_url(text: &str, port: f64) -> Option<String> {
    let urls: Vec<&str> = patterns()
        .host_url
        .find_iter(text)
        .map(|hit| strip_trailing_punctuation(&text[hit.range()]))
        .collect();
    let first = *urls.first()?;
    if let Some(parts) = urls
        .iter()
        .filter_map(|url| parse_public_url(url))
        .find(|parts| f64::from(parts.port) == port)
    {
        return Some(format_public_url(&parts));
    }
    Some(urls.iter().find(|url| url_matches_port(url, port)).copied().unwrap_or(first).to_owned())
}

/// The canonical URL for `port` in `devtunnel port list` output (which
/// reports each port's URI), without hosting anything.
pub fn port_list_url(output: &str, port: f64) -> Option<String> {
    patterns()
        .port_list_url
        .find_iter(output)
        .filter_map(|hit| parse_public_url(strip_trailing_punctuation(&output[hit.range()])))
        .find(|parts| f64::from(parts.port) == port)
        .map(|parts| format_public_url(&parts))
}

/// Connected hosts from `devtunnel show <id>`: the `Host connections : N` row
/// or a `"hostConnections"` / `"hostConnectionCount"` JSON field.
pub fn parse_host_connections(output: &str) -> Option<f64> {
    let p = patterns();
    let hit =
        p.host_connections_text.find(output).or_else(|| p.host_connections_json.find(output))?;
    output[hit.group(1)?].parse().ok()
}
