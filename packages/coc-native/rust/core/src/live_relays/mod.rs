//! The two relays that send a request to one open dashboard window over
//! `/ws` and wait for its answer: browser commands ([`browser`]) and dashboard
//! discovery ([`dashboard`]).
//!
//! Each relay decides which window serves a request, which answers count, and
//! when a waiting call ends. It holds no socket, promise or timer: an
//! operation returns the ordered *effects* its caller carries out:
//!
//! - `{ send: client, text, onFail? }`: write to a window's socket; when that
//!   throws, run the `onFail` operation.
//! - `{ finish: id, ok | error | aborted }`: settle a waiting call.
//! - `{ clock: id, run }`: pause or resume a waiting call's time limit.
//! - `{ allow: 'once' | 'always', site, … }`: remember an approved site.
//!
//! Windows are numbers the caller hands out, one per connected socket.

pub mod browser;
mod browser_result;
pub mod dashboard;

use crate::ralph::json::Js;

/// The effects of one operation, in order.
#[derive(Default)]
struct Effects(Vec<Js>);

impl Effects {
    fn send(&mut self, client: u32, message: &Js, on_fail: Option<Js>) {
        self.0.push(Js::obj(vec![
            ("send", Js::Num(client.into())),
            ("text", Js::str(message.stringify().unwrap_or_default())),
            ("onFail", on_fail.unwrap_or(Js::Undef)),
        ]));
    }

    fn finish(&mut self, id: &str, outcome: Vec<(&str, Js)>) {
        let mut effect = vec![("finish", Js::str(id))];
        effect.extend(outcome);
        self.0.push(Js::obj(effect));
    }

    fn answer(self, more: Vec<(&str, Js)>) -> Js {
        let mut answer = vec![("effects", Js::Arr(self.0))];
        answer.extend(more);
        Js::obj(answer)
    }
}

/// A `Map` that keeps insertion order, for the few windows and calls open at once.
struct Ordered<K, V>(Vec<(K, V)>);

impl<K, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<K: PartialEq, V> Ordered<K, V> {
    fn get(&self, key: &K) -> Option<&V> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, value)| value)
    }

    fn get_mut(&mut self, key: &K) -> Option<&mut V> {
        self.0.iter_mut().find(|(k, _)| k == key).map(|(_, value)| value)
    }

    fn has(&self, key: &K) -> bool {
        self.get(key).is_some()
    }

    fn set(&mut self, key: K, value: V) {
        match self.get_mut(&key) {
            Some(old) => *old = value,
            None => self.0.push((key, value)),
        }
    }

    fn remove(&mut self, key: &K) -> Option<V> {
        let index = self.0.iter().position(|(k, _)| k == key)?;
        Some(self.0.remove(index).1)
    }

    fn values(&self) -> impl DoubleEndedIterator<Item = &V> {
        self.0.iter().map(|(_, value)| value)
    }
}

fn text<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

fn is_true(value: &Js, key: &str) -> bool {
    matches!(value.get(key), Some(Js::Bool(true)))
}

/// `Number.isSafeInteger(value) && value >= 0`.
fn count(value: Option<&Js>) -> Option<f64> {
    match value {
        Some(Js::Num(n)) if n.trunc() == *n && *n >= 0.0 && *n <= 9_007_199_254_740_991.0 => {
            Some(*n)
        }
        _ => None,
    }
}

fn only_keys(entries: &[(String, Js)], allowed: &[&str]) -> bool {
    entries.iter().all(|(key, _)| allowed.contains(&key.as_str()))
}

fn client(op: &Js) -> u32 {
    op.prop("client").to_number() as u32
}

/// The `op` name; an unknown one is a bug in the caller.
fn unknown(op: &Js) -> String {
    format!("Unknown relay operation: {}", op.prop("op").js_string())
}
