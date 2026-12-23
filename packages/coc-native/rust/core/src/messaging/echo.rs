//! Telling a message CoC sent, as its connector echoes it back, from a
//! request.

use super::js::{self, Re, Units};
use super::teams;

/// `text` with every run of white space as one space, trimmed.
pub fn echo_text(text: &str) -> String {
    js::string(&collapse(&js::units(text)))
}

pub(super) fn collapse(text: &[u16]) -> Units {
    thread_local!(static SPACE: Re = Re::new(r"\s+", "g"));
    let text = SPACE.with(|space| space.replace_all(text, |_, out| out.push(u16::from(b' '))));
    js::trim(&text).to_vec()
}

/// How a connector may render `chunk` when it echoes it: as sent, and for
/// Teams also without the HTML, once with its line breaks and once without.
/// Teams may also have encoded entities, which the caller decodes.
pub fn echo_forms(teams: bool, chunk: &str) -> Vec<String> {
    thread_local! {
        static BREAK: Re = Re::new(r"<br\s*\/?>", "gi");
        static BLOCK_END: Re = Re::new(r"<\/(p|div|li)>", "gi");
        static TAG: Re = Re::new("<[^>]*>", "g");
    }
    if !teams {
        return vec![chunk.to_owned()];
    }
    let sent = teams::format_outbound(chunk, true);
    let html = js::units(&sent);
    let replace = |re: &'static std::thread::LocalKey<Re>, text: &[u16], with: Option<u16>| {
        re.with(|re| re.replace_all(text, |_, out| out.extend(with)))
    };
    let lines = replace(&BREAK, &html, Some(js::NL));
    let lines = replace(&BLOCK_END, &lines, Some(js::NL));
    let plain = js::string(&replace(&TAG, &lines, None));
    let flat = js::string(&replace(&TAG, &html, None));
    vec![sent, plain, flat]
}
