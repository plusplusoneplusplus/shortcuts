//! HTTP for the remote transports: a redirect is followed only within the
//! server's own origin, so a server cannot send the client's headers elsewhere.

use std::str::FromStr;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE, LOCATION};
use reqwest::{Client, Method, Response, StatusCode};
use url::Url;

use super::session::McpError;

const MAX_REDIRECTS: usize = 5;

pub fn client() -> Result<Client, McpError> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| McpError::new(error.to_string()))
}

pub fn parse_url(url: &str) -> Result<Url, McpError> {
    Url::parse(url).map_err(|_| McpError::new("Invalid URL"))
}

pub fn header_map(headers: &[(String, String)]) -> Result<HeaderMap, McpError> {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        let header = HeaderName::from_str(name).ok().zip(HeaderValue::from_str(value.trim()).ok());
        // The value may be a secret, so only the name is told.
        let Some((name, value)) = header else {
            return Err(McpError::new(format!("Invalid HTTP header: {name}")));
        };
        map.insert(name, value);
    }
    Ok(map)
}

pub fn header(value: &str) -> HeaderValue {
    HeaderValue::from_str(value).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn target(response: &Response) -> Option<Url> {
    if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    response.url().join(response.headers().get(LOCATION)?.to_str().ok()?).ok()
}

fn within_origin(from: &Url, to: &Url) -> bool {
    let same_host = from.host_str() == to.host_str();
    let same =
        from.scheme() == to.scheme() && from.port_or_known_default() == to.port_or_known_default();
    let upgraded = from.scheme() == "http"
        && from.port().is_none()
        && to.scheme() == "https"
        && to.port().is_none();
    same_host && (same || upgraded)
}

pub async fn send(
    client: &Client,
    method: Method,
    url: &Url,
    headers: HeaderMap,
    body: Option<String>,
) -> Result<Response, McpError> {
    let mut url = url.clone();
    for redirects in 0.. {
        let mut request = client.request(method.clone(), url.clone()).headers(headers.clone());
        if let Some(body) = &body {
            request = request.body(body.clone());
        }
        let response = request.send().await.map_err(|_| McpError::new("fetch failed"))?;
        // The other redirects would turn a message into a GET.
        let keeps_method = method == Method::GET
            || matches!(
                response.status(),
                StatusCode::TEMPORARY_REDIRECT | StatusCode::PERMANENT_REDIRECT
            );
        let next = target(&response).filter(|next| {
            let adds_user = (!next.username().is_empty() || next.password().is_some())
                && (next.username(), next.password()) != (url.username(), url.password());
            keeps_method && redirects < MAX_REDIRECTS && !adds_user && within_origin(&url, next)
        });
        match next {
            Some(next) => url = next,
            None => return Ok(response),
        }
    }
    unreachable!("the loop returns")
}

/// The text for a redirect that was not followed.
pub fn unfollowed_redirect(response: &Response) -> Option<String> {
    let mut to = target(response)?;
    let _ = to.set_username("");
    let _ = to.set_password(None);
    to.set_query(None);
    to.set_fragment(None);
    let text = if to.scheme() == "http" && response.url().scheme() == "https" {
        let _ = to.set_scheme("https");
        format!("Redirect to plain http not followed; try {to} instead")
    } else {
        format!("Redirect to {to} not followed")
    };
    Some(format!("{text} (redirectPolicy: 'same-origin')"))
}

/// The lowercase `type/subtype` of the answer.
pub fn media_type(response: &Response) -> Option<String> {
    let value = response.headers().get(CONTENT_TYPE)?.to_str().ok()?;
    Some(value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_same_origin_or_its_https_form_is_followed() {
        let within = |from: &str, to: &str| {
            within_origin(&Url::parse(from).unwrap(), &Url::parse(to).unwrap())
        };
        assert!(within("https://a.test/x", "https://a.test:443/y"));
        assert!(within("http://a.test/x", "https://a.test/x"));
        assert!(!within("https://a.test/x", "http://a.test/x"));
        assert!(!within("http://a.test:8080/x", "https://a.test/x"));
        assert!(!within("https://a.test/x", "https://b.test/x"));
        assert!(!within("http://a.test:1/x", "http://a.test:2/x"));
    }
}
