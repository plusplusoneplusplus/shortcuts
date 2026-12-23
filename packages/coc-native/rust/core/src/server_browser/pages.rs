//! Which pages the server's browser may show, and which cookies come with a
//! shared sign-in. A cookie's value only passes through: no error or log may
//! hold one.

use url::Url;

use crate::ralph::json::Js;
use crate::shared_helpers::browser::site;

const LOCAL_PAGES_ONLY: &str = "This browser runs on the CoC server and opens only pages that machine serves, such as http://localhost:3000";

fn shared(sites: &Js) -> Vec<String> {
    match sites {
        Js::Arr(sites) => sites.iter().map(Js::js_string).collect(),
        _ => Vec::new(),
    }
}

/// An http(s) page on this machine: `localhost`, `*.localhost` or a loopback
/// address, on any port.
fn is_local(url: &str) -> bool {
    Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) && site(url).is_none()
}

/// Whether a window may show `url` at the top level: this machine's pages, and
/// over https the sites whose sign-in was shared with that window.
pub(super) fn allowed(url: &str, sites: &Js) -> bool {
    is_local(url)
        || url.starts_with("https:") && site(url).is_some_and(|site| shared(sites).contains(&site))
}

pub(super) fn refusal(url: &str, sites: &Js) -> String {
    let sites = shared(sites);
    if sites.is_empty() {
        return format!("{LOCAL_PAGES_ONLY}. Blocked: {url}");
    }
    let sites = sites.join(", ");
    format!(
        "This window opens only {sites} and pages the CoC server's machine serves. Blocked: {url}"
    )
}

/// The site of a shared sign-in and its own cookies, as DevTools stores them.
/// Cookies of any other site are left out.
pub(super) fn sign_in(url: &str, cookies: &Js) -> Result<Js, String> {
    let site_of = |url: &str| site(url).filter(|_| url.starts_with("https:"));
    let site = site_of(url).ok_or("Only an https site can share its sign-in")?;
    let cookies = match cookies {
        Js::Arr(cookies) => cookies.as_slice(),
        _ => &[],
    };
    let own: Vec<Js> = cookies
        .iter()
        .filter_map(|cookie| {
            let domain = cookie.prop("domain").js_string();
            let host = domain.strip_prefix('.').unwrap_or(&domain);
            let path = cookie.prop("path").js_string();
            (site_of(&format!("https://{host}/")).as_ref() == Some(&site))
                .then(|| stored_cookie(cookie, &domain, &format!("https://{host}{path}")))
        })
        .collect();
    if own.is_empty() {
        return Err(format!("There is no sign-in for {site} to share"));
    }
    Ok(Js::obj(vec![("site", Js::Str(site)), ("cookies", Js::Arr(own))]))
}

/// Without a `domain`, Chromium keeps a cookie to the exact host, as `__Host-`
/// cookies require.
fn stored_cookie(cookie: &Js, domain: &str, url: &str) -> Js {
    let keys = ["name", "value", "path", "secure", "httpOnly", "sameSite", "expires"];
    let mut fields: Vec<(&str, Js)> = keys.iter().map(|key| (*key, cookie.prop(key))).collect();
    fields.push(("url", Js::str(url)));
    if domain.starts_with('.') {
        fields.push(("domain", Js::str(domain)));
    }
    Js::obj(fields)
}
