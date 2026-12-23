//! Which servers get a link, and where a thread's message from another server
//! may go.
//!
//! A server posts a received message only where the sender may write: into a
//! project it owns, when the sender hosts one of that project's threads; or
//! into a chat in a sandbox it hosts for the sender. Anything else is refused.
//! A refusal is an answer, so the sender does not retry it.

use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

/// Runs one operation; `op` names it.
pub fn run(op: &Js) -> Result<Js, String> {
    Ok(match op.prop("op").js_string().as_str() {
        "dialable" => dialable(op),
        "threadMessage" => thread_message(op),
        other => return Err(format!("unknown peer channel operation {other}")),
    })
}

fn filled(value: &Js) -> bool {
    matches!(value, Js::Str(text) if !js_trim(text).is_empty())
}

/// `{ servers, self }`: the peers this server can dial, one per identity.
fn dialable(op: &Js) -> Js {
    let Js::Arr(servers) = op.prop("servers") else { return Js::Arr(Vec::new()) };
    let own = op.prop("self");
    let mut peers: Vec<(Js, Js)> = Vec::new();
    for server in servers {
        let (identity, url) = (server.prop("serverIdentity"), server.prop("effectiveUrl"));
        let known = peers.iter().any(|(peer, _)| *peer == identity);
        if identity.truthy() && url.truthy() && identity != own && !known {
            peers.push((identity, url));
        }
    }
    let peer = |(identity, url)| Js::obj(vec![("identity", identity), ("url", url)]);
    Js::Arr(peers.into_iter().map(peer).collect())
}

fn refuse(reason: &str) -> Js {
    Js::obj(vec![("refused", Js::str(reason))])
}

/// `{ payload, from, thread?, projectChat?, local?, sibling?, peer? }`.
///
/// `from` is the sending server. The rest is what this server stored:
/// `thread` is the project's thread in the named sandbox on that server,
/// `local` the target chat here, `sibling` the target as a thread of the
/// project on another server, and `peer` that server's identity.
///
/// Answers `{ post, relayFrom }` with the chat to post to, `{ forward, peer,
/// relayFrom }` with the sibling chat to pass it on to, or `{ refused }`.
fn thread_message(op: &Js) -> Js {
    let payload = op.prop("payload");
    let (target, sender) = (payload.prop("target"), payload.prop("from"));
    let well_formed = filled(&payload.prop("content"))
        && matches!(target, Js::Str(_))
        && sender.prop("chatId").truthy();
    if !well_formed {
        return refuse("malformed thread message");
    }
    let thread = op.prop("thread");
    let member = thread.truthy();
    let title = [sender.prop("title"), thread.prop("title")].into_iter().find(Js::truthy);
    let relay = Js::obj(vec![
        ("source", Js::str("chat")),
        ("chatId", sender.prop("chatId")),
        ("workspaceId", thread.prop("workspaceId")),
        ("title", title.unwrap_or(Js::Undef)),
        ("role", Js::str("thread")),
    ]);
    let post = |chat: Js| Js::obj(vec![("post", chat), ("relayFrom", relay.clone())]);

    if target == Js::str("project") {
        if !member {
            return refuse("the sender is not a thread of that project on this server");
        }
        let chat = op.prop("projectChat");
        return if chat.truthy() {
            post(chat)
        } else {
            refuse("that project has no project chat here")
        };
    }
    let local = op.prop("local");
    if local.truthy() {
        let hosted = local.prop("hostedFor") == op.prop("from");
        let same_project = member && local.prop("projectId") == payload.prop("project");
        return if hosted || same_project {
            post(target)
        } else {
            refuse("the sender may not message that chat")
        };
    }
    // A sibling thread on another server: this one owns the project and
    // passes the message on.
    let (sibling, peer) = (op.prop("sibling"), op.prop("peer"));
    if !member || !sibling.truthy() || !peer.truthy() {
        return refuse("unknown chat");
    }
    Js::obj(vec![("forward", sibling.prop("processId")), ("peer", peer), ("relayFrom", relay)])
}
