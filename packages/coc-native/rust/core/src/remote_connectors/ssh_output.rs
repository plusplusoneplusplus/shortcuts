//! What `ssh -v` says about one tunnel: whether the local forward is up, why
//! it is not, and which line to show when the wait for CoC runs out.

use crate::devtunnel::js::number_string;

/// How much of an unfinished line is kept, in UTF-16 code units.
const PENDING_LIMIT: usize = 4_096;
const NEWLINE: u16 = b'\n' as u16;

/// Reads the stderr of one `ssh` child.
pub struct SshOutput {
    /// `<port>.`, as it ends the "listening on" line.
    port: String,
    pending: Vec<u16>,
    listening: bool,
    session: bool,
    connecting: bool,
    connected: bool,
    failed: bool,
}

impl SshOutput {
    pub fn new(local_port: f64) -> Self {
        Self {
            port: format!("{}.", number_string(local_port)),
            pending: Vec::new(),
            listening: false,
            session: false,
            connecting: false,
            connected: false,
            failed: false,
        }
    }

    /// Read a chunk. Returns the finished lines that are not debug output, for
    /// the error text of the child.
    pub fn push(&mut self, chunk: &str) -> String {
        let mut units = std::mem::take(&mut self.pending);
        units.extend(chunk.encode_utf16());
        let mut messages = String::new();
        let mut rest = units.as_slice();
        while let Some(end) = rest.iter().position(|&unit| unit == NEWLINE) {
            self.line(&String::from_utf16_lossy(&rest[..end]), &mut messages);
            rest = &rest[end + 1..];
        }
        self.pending = rest[rest.len().saturating_sub(PENDING_LIMIT)..].to_vec();
        messages
    }

    /// The child ended: read what is left without a newline. The text stays,
    /// since a pipe can still deliver the rest of the line after the exit.
    pub fn end(&mut self) -> String {
        let mut messages = String::new();
        if !self.pending.is_empty() {
            let line = String::from_utf16_lossy(&self.pending);
            self.line(&line, &mut messages);
        }
        messages
    }

    /// The forward listens and ssh signed in.
    pub fn confirmed(&self) -> bool {
        self.listening && self.session
    }

    /// The local port could not be bound.
    pub fn failed(&self) -> bool {
        self.failed
    }

    /// How far ssh got, for the error when the wait runs out.
    pub fn timeout_message(&self, label: &str) -> Option<String> {
        if self.confirmed() {
            Some(coc_not_answering(label))
        } else if self.connected {
            Some(format!("Connected to {label}, but SSH sign-in didn't finish."))
        } else if self.connecting {
            Some(format!(
                "{label} doesn't answer over SSH. It may be off, asleep or not on the network."
            ))
        } else {
            None
        }
    }

    fn line(&mut self, line: &str, messages: &mut String) {
        match debug_text(line) {
            Some(text) => {
                self.connecting |= text
                    .strip_prefix(' ')
                    .is_some_and(|text| has_word(text, "Connecting to", true));
                self.connected |= line.contains("Connection established.")
                    || has_word(line, "Remote protocol version", false)
                    || has_word(line, "Authenticating to", false);
            }
            None => {
                messages.push_str(line);
                messages.push('\n');
            }
        }
        self.listening |= self.is_listening(line);
        self.session |= line.contains("Entering interactive session.");
        self.failed |= is_forward_bind_error(line);
    }

    fn is_listening(&self, line: &str) -> bool {
        line.match_indices("Local forwarding listening on ").any(|(at, found)| {
            let rest = &line[at + found.len()..];
            ["127.0.0.1", "0.0.0.0", "::"].iter().any(|address| {
                rest.strip_prefix(address)
                    .and_then(|rest| rest.strip_prefix(" port "))
                    .is_some_and(|rest| rest.starts_with(&self.port))
            })
        })
    }
}

/// ssh could not bind the local port.
pub fn is_forward_bind_error(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    ["could not request local forwarding", "address already in use", "cannot listen to port"]
        .iter()
        .any(|error| text.contains(error))
}

/// The local port is taken by something that is not the saved server.
pub fn port_conflict(local_port: f64, has_expected: bool, answered: bool) -> String {
    let detail = if !has_expected {
        "no server identity is saved"
    } else if answered {
        "the server identity does not match"
    } else {
        "it did not answer as a CoC server"
    };
    format!(
        "Local port {} is in use and {detail}. Free the port or choose another local port.",
        number_string(local_port)
    )
}

/// The tunnel works, but no CoC answers behind it.
pub fn coc_not_answering(label: &str) -> String {
    format!("Connected to {label}, but CoC isn't answering there.")
}

/// What follows `debug1:`, `debug2:` or `debug3:`, or None for other lines.
fn debug_text(line: &str) -> Option<&str> {
    line.strip_prefix("debug")?.strip_prefix(['1', '2', '3'])?.strip_prefix(':')
}

/// `phrase` occurs (at the start only, when `anchored`) and a word ends there.
fn has_word(text: &str, phrase: &str, anchored: bool) -> bool {
    text.match_indices(phrase).take_while(|(at, _)| !anchored || *at == 0).any(|(at, _)| {
        !text[at + phrase.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LISTENING: &str = "debug1: Local forwarding listening on 127.0.0.1 port 4000.\r\n";
    const SESSION: &str = "debug1: Entering interactive session.\r\n";

    #[test]
    fn confirms_a_forward_once_it_listens_and_ssh_signed_in() {
        let mut output = SshOutput::new(4000.0);
        assert_eq!(output.push(LISTENING), "");
        assert!(!output.confirmed());
        // Chunks can end anywhere.
        let (a, b) = SESSION.split_at(20);
        output.push(a);
        assert!(!output.confirmed());
        output.push(b);
        assert!(output.confirmed());
        assert!(!output.failed());
    }

    #[test]
    fn another_port_or_address_does_not_confirm() {
        for line in [
            "debug1: Local forwarding listening on 127.0.0.1 port 40001.\n",
            "debug1: Local forwarding listening on 10.0.0.1 port 4000.\n",
            "debug1: Local forwarding listening on ::1 port 4000.\n",
            "debug1: Local forwarding listening on 127.0.0.1 port 4000\n",
        ] {
            let mut output = SshOutput::new(4000.0);
            output.push(line);
            output.push(SESSION);
            assert!(!output.confirmed(), "{line}");
        }
    }

    #[test]
    fn a_taken_port_fails_the_forward_and_is_kept_for_the_error() {
        for line in [
            "bind [127.0.0.1]:4000: Address already in use",
            "channel_setup_fwd_listener_tcpip: cannot listen to port: 4000",
            "Could not request local forwarding.",
        ] {
            let mut output = SshOutput::new(4000.0);
            assert_eq!(output.push(&format!("debug1: x\n{line}")), "");
            assert!(!output.failed());
            // The child can exit without a last newline.
            assert_eq!(output.end(), format!("{line}\n"));
            assert!(output.failed(), "{line}");
        }
    }

    #[test]
    fn a_line_can_finish_after_the_exit() {
        let mut output = SshOutput::new(4000.0);
        output.push("cannot listen");
        assert_eq!(output.end(), "cannot listen\n");
        assert!(!output.failed());
        assert_eq!(output.push(" to port: 4000\n"), "cannot listen to port: 4000\n");
        assert!(output.failed());
    }

    #[test]
    fn keeps_the_end_of_a_very_long_line() {
        let mut output = SshOutput::new(4000.0);
        output.push(&"é".repeat(5_000));
        assert_eq!(output.end(), format!("{}\n", "é".repeat(PENDING_LIMIT)));
    }

    #[test]
    fn says_how_far_ssh_got() {
        let mut output = SshOutput::new(4000.0);
        let mut after = |line: &str| {
            output.push(line);
            output.timeout_message("Box")
        };
        assert_eq!(after("debug1: Reading configuration data\n"), None);
        assert_eq!(after("Connecting to box\n"), None);
        assert_eq!(after("debug1: Connecting tomorrow\n"), None);
        assert_eq!(
            after("debug1: Connecting to box [10.0.0.2] port 22.\n").as_deref(),
            Some("Box doesn't answer over SSH. It may be off, asleep or not on the network.")
        );
        assert_eq!(
            after("debug1: Connection established.\n").as_deref(),
            Some("Connected to Box, but SSH sign-in didn't finish.")
        );
        after(LISTENING);
        assert_eq!(
            after(SESSION).as_deref(),
            Some("Connected to Box, but CoC isn't answering there.")
        );
    }

    #[test]
    fn explains_who_holds_the_port() {
        let text = |expected, answered| port_conflict(4000.0, expected, answered);
        assert!(text(false, true).contains("4000 is in use and no server identity is saved."));
        assert!(text(true, true).contains("the server identity does not match."));
        assert!(text(true, false).contains("it did not answer as a CoC server."));
    }
}
