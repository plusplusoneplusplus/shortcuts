//! What a person sees: the start page, the page for a sign-in code, and what
//! a shared link shows.

use axum::http::{header, Method};

use super::login::CODE_PAGE;
use super::{Call, Item, Reply, State, PEOPLE};

const STYLE: &str = "body{font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:3rem auto;\
padding:0 1rem;color:#1b1b1b;background:#fff}h1{font-size:1.4rem}h2{font-size:1.05rem;margin-top:2rem}\
input,button{font:inherit;padding:.45rem .8rem;border:1px solid #888;border-radius:6px}\
button{background:#0f6cbd;border-color:#0f6cbd;color:#fff;cursor:pointer}\
button.plain{background:#fff;color:#1b1b1b;border-color:#888}form{display:flex;gap:.6rem;flex-wrap:wrap;\
margin:.8rem 0}.note{color:#5c5c5c;font-size:.9rem}iframe,img{width:100%;border:1px solid #ccc;\
border-radius:6px}iframe{height:75vh}img{height:auto}li{margin:.3rem 0}";

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn page(status: u16, title: &str, body: &str) -> Reply {
    let html = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title>\
         <style>{STYLE}</style><p class=\"note\">Mock OneDrive: nothing here is real.</p>\
         <h1>{title}</h1>{body}</html>",
        title = escape(title),
    );
    Reply::new(status, "text/html; charset=utf-8", html)
}

fn person_buttons() -> String {
    let button = |person: &&super::Person| {
        format!("<button name=\"as\" value=\"{}\">{}</button>", person.key, escape(person.login))
    };
    PEOPLE.iter().map(button).collect()
}

pub fn answer(state: &mut State, call: &Call) -> Option<Reply> {
    match (&call.method, call.path.as_str()) {
        (&Method::GET, "/") => Some(start_page(state)),
        (&Method::POST, "/") => {
            match call.form().get("do").map(String::as_str) {
                Some("expire") => state.expire_tokens(),
                Some("sign-out") => state.sign_everyone_out(),
                Some("full") => state.trouble.is_full ^= true,
                Some("no-anyone") => state.trouble.no_links_for_anyone ^= true,
                _ => return None,
            }
            Some(Reply::empty(303).with(header::LOCATION, "/"))
        }
        (&Method::GET, path) => {
            let rest = path.strip_prefix("/s/")?;
            Some(match rest.strip_suffix("/file") {
                Some(link) => shared(state, call, link, true),
                None => shared(state, call, rest, false),
            })
        }
        _ => None,
    }
}

fn start_page(state: &State) -> Reply {
    let file = |item: &Item| {
        let link = |link: &super::Link| {
            format!(" <a href=\"/s/{}\">{} link</a>", link.id, escape(&link.scope))
        };
        let links: String = item.links.iter().map(link).collect();
        let links = if links.is_empty() { " (not shared)".to_owned() } else { links };
        format!(
            "<li>{} <span class=\"note\">{}</span>{links}</li>",
            escape(&item.name),
            item.owner.login
        )
    };
    let files: String = state.items.iter().map(file).collect();
    let files =
        if files.is_empty() { "<p>No files.</p>".into() } else { format!("<ul>{files}</ul>") };
    let button = |what: &str, label: &str| {
        format!("<button class=\"plain\" name=\"do\" value=\"{what}\">{label}</button>")
    };
    let trouble = &state.trouble;
    let buttons = [
        button("expire", "End the access tokens"),
        button("sign-out", "Sign everyone out"),
        button("full", if trouble.is_full { "Make room again" } else { "Make the storage full" }),
        button(
            "no-anyone",
            if trouble.no_links_for_anyone {
                "Allow links for anyone"
            } else {
                "Forbid links for anyone"
            },
        ),
    ];
    let body = format!(
        "<h2>Files in CoC's folder</h2>{files}\
         <h2>Sign in</h2><p><a href=\"/common{CODE_PAGE}\">Type a sign-in code</a></p>\
         <h2>Try what can go wrong</h2><form method=\"post\">{}</form>",
        buttons.concat()
    );
    page(200, "Mock OneDrive", &body)
}

/// Where the person types the code that CoC shows, and says who they are.
pub fn code_page(state: &mut State, call: &Call) -> Option<Reply> {
    if call.method == Method::GET {
        let body = format!(
            "<p>Type the code CoC shows, and choose who signs in.</p><form method=\"post\">\
             <input name=\"code\" aria-label=\"Code\" autocomplete=\"off\" required autofocus>{}\
             <button class=\"plain\" name=\"as\" value=\"nobody\">Refuse</button></form>",
            person_buttons()
        );
        return Some(page(200, "Sign in to CoC", &body));
    }
    let form = call.form();
    let (code, by) = (form.get("code")?, form.get("as")?);
    let who = PEOPLE.into_iter().find(|person| person.key == by);
    Some(if !state.answer(code, who) {
        page(400, "That code didn't work", "<p>Go back and check it.</p>")
    } else if who.is_some() {
        page(200, "You're signed in", "<p>You can close this page and go back to CoC.</p>")
    } else {
        page(200, "Sign-in refused", "<p>You can close this page.</p>")
    })
}

/// A link's page, or with `raw` the file in it.
fn shared(state: &State, call: &Call, link: &str, raw: bool) -> Reply {
    let Some((item, link)) = state.linked(link) else {
        return page(404, "This link doesn't work any more", "<p>The file isn't shared.</p>");
    };
    let viewer = call.query().remove("as");
    if link.scope == "organization" {
        let person = PEOPLE.into_iter().find(|person| Some(person.key) == viewer.as_deref());
        match person {
            None => {
                let ask = "<p>Only people in this organization can open it. Who are you?</p>";
                return page(401, "Sign in", &format!("{ask}<form>{}</form>", person_buttons()));
            }
            Some(person) if person.tenant != item.owner.tenant => {
                return page(403, "You don't have access", "<p>It's for another organization.</p>");
            }
            Some(_) => {}
        }
    }
    let kind = item.content_type.split(';').next().unwrap_or_default();
    // A web page is only handed over as a file, so nothing in it runs here.
    let is_shown = kind == "application/pdf"
        || kind == "text/markdown"
        || kind == "text/plain"
        || (kind.starts_with("image/") && kind != "image/svg+xml");
    if raw {
        let name: String = item.name.replace(['"', '\\'], "_");
        let (kind, how) = match kind {
            "text/markdown" => ("text/plain; charset=utf-8", "inline"),
            _ if is_shown => (item.content_type.as_str(), "inline"),
            _ => ("application/octet-stream", "attachment"),
        };
        let ascii = if name.is_ascii() { name } else { "file".to_owned() };
        return Reply::new(200, kind, item.bytes.clone())
            .with(header::CONTENT_DISPOSITION, format!("{how}; filename=\"{ascii}\""))
            .with(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    }
    let viewer = viewer.map(|viewer| format!("?as={}", escape(&viewer))).unwrap_or_default();
    let file = format!("/s/{}/file{viewer}", link.id);
    let view = if !is_shown {
        "<p>OneDrive has no preview of this file.</p>".to_owned()
    } else if kind.starts_with("image/") {
        format!("<img src=\"{file}\" alt=\"\">")
    } else {
        format!("<iframe src=\"{file}\" title=\"The file\"></iframe>")
    };
    let owner = escape(item.owner.login);
    let body = format!(
        "<p class=\"note\">Shared by {owner}. You can only view it.</p>{view}\
         <p><a href=\"{file}\" download>Download</a></p>"
    );
    page(200, &item.name, &body)
}
