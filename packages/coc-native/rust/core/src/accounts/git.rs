//! Which repository and host a Git credential is for, and the `GIT_CONFIG_*`
//! environment that makes Git ask coc for it.

use std::sync::LazyLock;

use regex::Regex;
use url::Url;

use super::{items, text};
use crate::devtunnel::js::number_string;
use crate::providers::accounts::parse_account_remote;
use crate::ralph::json::Js;
use crate::voice::js::trim;

static SCP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[^@/]+@([^:/]+):([^\n\r\u{2028}\u{2029}]+)$").expect("a valid pattern")
});

/// `owner/name` of a GitHub remote on `host`.
pub(super) fn github_repo(remote: &str, host: &str) -> Option<String> {
    let remote = trim(remote);
    let (remote_host, path) = match SCP.captures(remote) {
        Some(parts) if !remote.contains("://") => (parts[1].to_owned(), parts[2].to_owned()),
        _ => {
            let url = Url::parse(remote).ok()?;
            (url.host_str().unwrap_or("").to_owned(), url.path().to_owned())
        }
    };
    if remote_host.to_lowercase() != host.to_lowercase() {
        return None;
    }
    let mut parts = path.split('/').filter(|part| !part.is_empty());
    let (owner, name) = (parts.next()?, parts.next()?);
    let name = name.strip_suffix(".git").unwrap_or(name);
    (!name.is_empty()).then(|| format!("{owner}/{name}"))
}

/// The Git setting that sends a header to the https host of `remote` only.
pub fn header_key(remote: &str) -> Option<String> {
    let start = trim(remote).get(..8)?;
    if !start.eq_ignore_ascii_case("https://") {
        return None;
    }
    let host = parse_account_remote(remote)?.host;
    Some(format!("http.https://{host}/.extraheader"))
}

/// Git's credential protocol: `key=value` lines.
pub fn credential_request(input: &str) -> Js {
    let mut fields = Js::obj(vec![]);
    let lines: Vec<&str> = input.split('\n').collect();
    for (index, line) in lines.iter().enumerate() {
        // The last line has no line break, so a trailing CR belongs to it.
        let line =
            if index + 1 < lines.len() { line.strip_suffix('\r').unwrap_or(line) } else { line };
        if let Some((key, value)) = line.split_once('=').filter(|(key, _)| !key.is_empty()) {
            fields.set(key, Js::str(value));
        }
    }
    fields
}

/// The remote a request asks a credential for; none unless it is https.
pub fn credential_remote(request: &Js) -> Option<String> {
    let host = request.prop("host");
    if text(&request.prop("protocol")) != "https" || text(&host).is_empty() {
        return None;
    }
    let path = request.prop("path");
    Some(format!("https://{}/{}", text(&host), text(&path).trim_start_matches('/')))
}

fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// `Math.max(0, Number.parseInt(text, 10) || 0)`.
fn count(value: &str) -> f64 {
    let value = trim(value);
    let value = value.strip_prefix('+').unwrap_or(value);
    let digits = value.len() - value.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    value[..digits].parse().unwrap_or(0.0)
}

/// `GIT_CONFIG_*` entries for the credential helper on `hosts` (null: on every
/// host), numbered after the ones `count` says the environment already has.
pub(super) fn helper_env(op: &Js) -> Js {
    let helper = op.prop("helper");
    let coc = match text(&helper.prop("cocServer")) {
        "" => format!(
            "{}{} {}",
            if helper.prop("electron").truthy() { "ELECTRON_RUN_AS_NODE=1 " } else { "" },
            quote(text(&helper.prop("node"))),
            quote(text(&helper.prop("cli"))),
        ),
        // coc-server's own command line.
        binary => format!("{} coc --", quote(binary)),
    };
    let command =
        format!("!{coc} git-credential --data-dir {}", quote(text(&helper.prop("dataDir"))));
    let hosts = op.prop("hosts");
    let mut names: Vec<&str> = items(&hosts).iter().map(text).collect();
    names.sort_by_cached_key(|host| host.encode_utf16().collect::<Vec<_>>());
    names.dedup();
    let mut sections: Vec<String> =
        names.iter().map(|host| format!("credential.https://{host}")).collect();
    if matches!(hosts, Js::Null) {
        sections.push("credential".into());
    }

    let mut index = count(text(&op.prop("count")));
    let mut env = Js::obj(vec![]);
    for section in sections {
        // The empty helper resets the machine's own, so Git asks only coc.
        for (key, value) in [("helper", ""), ("helper", command.as_str()), ("useHttpPath", "true")]
        {
            let number = number_string(index);
            let key = Js::Str(format!("{section}.{key}"));
            env.set(&format!("GIT_CONFIG_KEY_{number}"), key);
            env.set(&format!("GIT_CONFIG_VALUE_{number}"), Js::str(value));
            index += 1.0;
        }
    }
    if index > 0.0 {
        env.set("GIT_CONFIG_COUNT", Js::Str(number_string(index)));
    }
    env
}
