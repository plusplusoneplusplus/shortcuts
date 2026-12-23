//! One skill read with a time limit. The read goes on after the limit and the
//! next caller joins it, so a stalled folder never holds more than one thread.

use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use super::folder::{read_skill_directory, SkillEntry};
use crate::forge_skills::node_path::join;

/// How long a skill of a Global source is waited for.
pub const WAIT: Duration = Duration::from_millis(750);

type Found = Option<SkillEntry>;
type Waiting = Vec<mpsc::Sender<Found>>;

static READING: LazyLock<Mutex<HashMap<String, Waiting>>> = LazyLock::new(Mutex::default);

/// The skill `name` in `folder`, `None` when it has no `SKILL.md`; one that
/// isn't read within [`WAIT`] has the read error `ETIMEDOUT`.
pub fn inspect_skill(folder: &str, name: &str) -> Found {
    let name_of = name.to_owned();
    inspect(join(&[folder, name]), name, WAIT, move |dir| {
        read_skill_directory(dir.as_ref(), &name_of)
    })
}

fn inspect(
    dir: String,
    name: &str,
    wait: Duration,
    read: impl FnOnce(&str) -> Found + Send + 'static,
) -> Found {
    let (tell, told) = mpsc::channel();
    let running = {
        let mut reading = READING.lock().unwrap_or_else(PoisonError::into_inner);
        let waiting = reading.entry(dir.clone()).or_default();
        waiting.push(tell);
        waiting.len() > 1
    };
    if !running {
        thread::spawn(move || {
            let found = read(&dir);
            let waiting = READING.lock().unwrap_or_else(PoisonError::into_inner).remove(&dir);
            for tell in waiting.unwrap_or_default() {
                let _ = tell.send(found.clone());
            }
        });
    }
    let late = SkillEntry {
        name: name.to_owned(),
        read_error: Some("ETIMEDOUT".to_owned()),
        ..SkillEntry::default()
    };
    told.recv_timeout(wait).unwrap_or(Some(late))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_stalled_read_times_out_and_is_shared() {
        let (release, held) = mpsc::channel::<()>();
        let started = Arc::new(Mutex::new(0));
        let look = |wait, held: Option<mpsc::Receiver<()>>| {
            let started = Arc::clone(&started);
            inspect("/test/stalled".to_owned(), "s", wait, move |_| {
                *started.lock().unwrap() += 1;
                let _ = held.map(|held| held.recv());
                Some(SkillEntry { name: "read".to_owned(), ..SkillEntry::default() })
            })
        };
        let late = look(Duration::from_millis(20), Some(held)).unwrap();
        assert_eq!((late.name.as_str(), late.read_error.as_deref()), ("s", Some("ETIMEDOUT")));
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            drop(release);
        });
        let read = look(Duration::from_secs(20), None).unwrap();
        assert_eq!((read.name.as_str(), read.read_error), ("read", None));
        assert_eq!(*started.lock().unwrap(), 1);
    }
}
