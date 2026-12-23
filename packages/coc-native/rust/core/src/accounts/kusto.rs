//! Which identity, cluster and audience a Kusto sign-in may use. Each answers
//! `{ value }`, or `{ error }` with a message that quotes none of its input.

use std::sync::LazyLock;

use regex::Regex;
use url::Url;

use super::text;
use crate::ralph::json::Js;

/// Trusted ADX (public, sovereign, MFA), Synapse and Fabric destinations. Any
/// other host could supply sign-in metadata and receive the token.
const CLUSTER_SUFFIXES: [&str; 11] = [
    ".kusto.windows.net",
    ".kustomfa.windows.net",
    ".kustodev.windows.net",
    ".kusto.usgovcloudapi.net",
    ".kustomfa.usgovcloudapi.net",
    ".kusto.chinacloudapi.cn",
    ".kustomfa.chinacloudapi.cn",
    ".kusto.azuresynapse.net",
    ".kusto.azuresynapse.azure.cn",
    ".kusto.data.microsoft.com",
    ".kusto.fabric.microsoft.com",
];
const MAX_LENGTH: usize = 2048;

static GUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .expect("a valid pattern")
});

fn value(value: Js) -> Js {
    Js::obj(vec![("value", value)])
}

fn error(message: &str) -> Js {
    Js::obj(vec![("error", Js::Str(format!("Kusto Rust auth{message}")))])
}

/// The configured Azure CLI account: all three parts, or none for the active
/// account (`{}`).
pub(super) fn identity(config: &Js) -> Js {
    let parts = ["account", "tenant", "subscription"].map(|key| config.prop(key));
    if !parts.iter().any(Js::truthy) {
        return Js::obj(vec![]);
    }
    if !parts.iter().all(Js::truthy) {
        return error(": set kusto.azureCli.account, tenant and subscription on the server host.");
    }
    let [account, tenant, subscription] = &parts;
    let name = text(account);
    let plain = |c: char| c.is_ascii_alphanumeric() || "._:/@-".contains(c);
    let valid = !name.is_empty()
        && name.len() <= MAX_LENGTH
        && !name.starts_with('-')
        && name.chars().all(plain)
        && GUID.is_match(text(tenant))
        && GUID.is_match(text(subscription));
    if !valid {
        return error(": invalid host configuration. Use the exact CLI user.name and tenant/subscription UUIDs.");
    }
    let [account, tenant, subscription] = parts;
    value(Js::obj(vec![("account", account), ("tenant", tenant), ("subscription", subscription)]))
}

/// An https URL with nothing but a host and a path.
fn plain_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().unwrap_or("").is_empty()
        && url.port().is_none()
        && url.query().unwrap_or("").is_empty()
        && url.fragment().unwrap_or("").is_empty()
}

/// The origin of a cluster that may be sent a token.
pub(super) fn cluster(address: &str) -> Js {
    let Ok(url) = Url::parse(address) else {
        return error(": invalid cluster URL.");
    };
    let host = url.host_str().unwrap_or("");
    let trusted = plain_https(&url)
        && url.path() == "/"
        && host.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || ".-".contains(c))
        && CLUSTER_SUFFIXES.iter().any(|suffix| host.ends_with(suffix));
    if !trusted {
        return error(" requires an HTTPS ADX, Synapse or Fabric cluster origin without credentials, paths, query, fragment or custom port.");
    }
    value(Js::Str(format!("https://{host}")))
}

/// The audience of the one `/.default` scope the SDK asks for. It is the
/// cluster's metadata audience, not necessarily its origin.
pub(super) fn resource(scopes: &Js) -> Js {
    let scope = match scopes {
        Js::Str(scope) => Some(scope),
        Js::Arr(list) => match list.as_slice() {
            [Js::Str(scope)] => Some(scope),
            _ => None,
        },
        _ => None,
    };
    let Some(resource) = scope.and_then(|scope| scope.strip_suffix("/.default")) else {
        return error(": expected one SDK audience /.default scope.");
    };
    let plain = |c: char| c.is_ascii_alphanumeric() || "._:/-".contains(c);
    let valid = GUID.is_match(resource)
        || (resource.len() <= MAX_LENGTH
            && resource.strip_prefix("https://").is_some_and(|rest| !rest.is_empty())
            && resource.chars().all(plain)
            && Url::parse(resource).is_ok_and(|url| plain_https(&url)));
    if !valid {
        return error(": unsupported SDK audience.");
    }
    // As the SDK spells it, trailing slash included: it appends /.default verbatim.
    value(Js::str(resource))
}
