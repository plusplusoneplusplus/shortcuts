//! The moves as they are stored on the project's server: one JSON record per
//! move in the shared `documents` table, by project.

use coc_api_core::thread_move::{self as rules, Event};
use serde::{Deserialize, Serialize};

use crate::sqlite::Database;
use crate::store::documents::Documents;

const COLLECTION: &str = "thread-moves";

/// [`rules::Phase`] as it is stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Preparing,
    Pausing,
    Copying,
    Continuing,
    Closing,
    Moved,
    GoingBack,
    Cancelled,
}

impl Phase {
    pub fn rule(self) -> rules::Phase {
        match self {
            Phase::Preparing => rules::Phase::Preparing,
            Phase::Pausing => rules::Phase::Pausing,
            Phase::Copying => rules::Phase::Copying,
            Phase::Continuing => rules::Phase::Continuing,
            Phase::Closing => rules::Phase::Closing,
            Phase::Moved => rules::Phase::Moved,
            Phase::GoingBack => rules::Phase::GoingBack,
            Phase::Cancelled => rules::Phase::Cancelled,
        }
    }

    fn of(rule: &rules::Phase) -> Self {
        match rule {
            rules::Phase::Preparing => Phase::Preparing,
            rules::Phase::Pausing => Phase::Pausing,
            rules::Phase::Copying => Phase::Copying,
            rules::Phase::Continuing => Phase::Continuing,
            rules::Phase::Closing => Phase::Closing,
            rules::Phase::Moved => Phase::Moved,
            rules::Phase::GoingBack => Phase::GoingBack,
            rules::Phase::Cancelled => Phase::Cancelled,
        }
    }

    pub fn finished(self) -> bool {
        rules::finished(&self.rule())
    }
}

/// A sandbox and the server it is on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Place {
    /// `None` is the project's own server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// Who that server was when the move began: no other one takes its place.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub identity: String,
    /// Empty until the target has made it.
    pub sandbox: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Move {
    pub id: String,
    pub from: Place,
    pub to: Place,
    /// Ignored files the user left out, relative to the sandbox's folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub leave_out: Vec<String>,
    pub phase: Phase,
    /// Since when its step fails, and why.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failing: Option<Failing>,
    /// Why it was given up; `None` when the user cancelled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gave_up: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Failing {
    pub since_ms: i64,
    pub error: String,
}

#[derive(Clone)]
pub struct Moves(Documents);

impl Moves {
    pub fn new(database: Database) -> Result<Self, String> {
        Documents::new(database, COLLECTION).map(Self).map_err(|error| error.to_string())
    }

    /// Stores a new move in place of the sandbox's finished ones. A sandbox has
    /// one move at a time.
    pub fn start(
        &self,
        project: &str,
        id: &str,
        from: Place,
        to: Place,
        leave_out: Vec<String>,
        now_ms: i64,
    ) -> Result<Move, String> {
        if from.server == to.server {
            return Err("The thread is on that computer already".into());
        }
        let id = id.to_owned();
        let (phase, failing, gave_up) = (Phase::Preparing, None, None);
        let new = Move { id, from, to, leave_out, phase, failing, gave_up };
        self.step(|| {
            let moves = self.list(project)?;
            if moves.iter().any(|known| !known.phase.finished() && known.touches(&new.from)) {
                return Err("The thread is being moved already".into());
            }
            for old in moves.iter().filter(|known| known.touches(&new.from)) {
                self.delete(project, &old.id)?;
            }
            self.put(project, &new, now_ms)?;
            Ok(new)
        })
    }

    pub fn get(&self, project: &str, id: &str) -> Result<Option<Move>, String> {
        let stored = self.0.get(project, id).map_err(|error| error.to_string())?;
        stored.map(|text| read(id, &text)).transpose()
    }

    pub fn list(&self, project: &str) -> Result<Vec<Move>, String> {
        let stored = self.0.list(project).map_err(|error| error.to_string())?;
        stored.iter().map(|(id, text)| read(id, text)).collect()
    }

    /// The projects that have moves.
    pub fn projects(&self) -> Result<Vec<String>, String> {
        self.0.list_workspace_ids().map_err(|error| error.to_string())
    }

    /// Stores what `event` leads to, and runs `with` in the same transaction,
    /// so either both are stored or neither. An event that comes too late, such
    /// as a cancel after the switch, changes nothing and answers `None`.
    pub fn store(
        &self,
        project: &str,
        id: &str,
        event: Event,
        now_ms: i64,
        with: impl FnOnce(&mut Move) -> Result<(), String>,
    ) -> Result<Option<Move>, String> {
        self.change(project, id, now_ms, |stored| {
            let Some(phase) = rules::next(&stored.phase.rule(), &event) else { return Ok(false) };
            stored.phase = Phase::of(&phase);
            stored.failing = None;
            with(stored)?;
            Ok(true)
        })
    }

    /// Notes the sandbox the target made.
    pub fn made(&self, project: &str, id: &str, sandbox: &str, now_ms: i64) -> Result<(), String> {
        let noted = self.change(project, id, now_ms, |stored| {
            stored.to.sandbox = sandbox.to_owned();
            Ok(true)
        });
        noted.map(drop)
    }

    /// Gives a move up for the user; `None` when it is too late.
    pub fn cancel(&self, project: &str, id: &str, now_ms: i64) -> Result<Option<Move>, String> {
        self.store(project, id, Event::GivenUp, now_ms, |_| Ok(()))
    }

    /// Forgets a finished move; false when it is not finished.
    pub fn forget(&self, project: &str, id: &str) -> Result<bool, String> {
        self.step(|| match self.get(project, id)? {
            Some(known) if !known.phase.finished() => Ok(false),
            _ => self.delete(project, id).map(|()| true),
        })
    }

    /// Notes that the step of `phase` failed, unless the move went on since.
    pub fn failed(
        &self,
        project: &str,
        id: &str,
        phase: Phase,
        error: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let noted = self.change(project, id, now_ms, |stored| {
            let since_ms = stored.failing.as_ref().map_or(now_ms, |failing| failing.since_ms);
            stored.failing = Some(Failing { since_ms, error: error.to_owned() });
            Ok(stored.phase == phase)
        });
        noted.map(drop)
    }

    /// Changes a move as it is stored now, if `change` says so.
    fn change(
        &self,
        project: &str,
        id: &str,
        now_ms: i64,
        change: impl FnOnce(&mut Move) -> Result<bool, String>,
    ) -> Result<Option<Move>, String> {
        self.step(|| {
            let mut stored = self.get(project, id)?.ok_or_else(|| format!("No move {id}"))?;
            if !change(&mut stored)? {
                return Ok(None);
            }
            self.put(project, &stored, now_ms)?;
            Ok(Some(stored))
        })
    }

    fn step<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.0.transaction_with(work).map_err(|error| error.to_string())?
    }

    fn delete(&self, project: &str, id: &str) -> Result<(), String> {
        self.0.delete(project, id).map(drop).map_err(|error| error.to_string())
    }

    fn put(&self, project: &str, stored: &Move, now_ms: i64) -> Result<(), String> {
        let text = serde_json::to_string(stored).map_err(|error| error.to_string())?;
        self.0.put(project, &stored.id, &text, now_ms).map_err(|error| error.to_string())
    }
}

impl Move {
    /// Where the chats are.
    pub fn at(&self) -> &Place {
        match rules::switched(&self.phase.rule()) {
            true => &self.to,
            false => &self.from,
        }
    }

    fn touches(&self, place: &Place) -> bool {
        let same = |own: &Place| own.server == place.server && own.sandbox == place.sandbox;
        same(&self.from) || same(&self.to)
    }
}

fn read(id: &str, text: &str) -> Result<Move, String> {
    serde_json::from_str(text).map_err(|error| format!("Move {id} can't be read: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(server: Option<&str>, sandbox: &str) -> Place {
        Place { server: server.map(Into::into), identity: String::new(), sandbox: sandbox.into() }
    }

    fn moves() -> Moves {
        Moves::new(Database::open(":memory:", false).unwrap()).unwrap()
    }

    fn start(moves: &Moves, id: &str) -> Result<Move, String> {
        moves.start("p", id, place(None, "sb1"), place(Some("mac"), "sb2"), vec![], 1)
    }

    #[test]
    fn a_sandbox_has_one_move_at_a_time() {
        let moves = moves();
        let first = start(&moves, "a").unwrap();
        assert_eq!(moves.get("p", "a").unwrap(), Some(first));
        assert_eq!(start(&moves, "b").unwrap_err(), "The thread is being moved already");
        let onward = moves.start("p", "b", place(Some("mac"), "sb2"), place(None, "x"), vec![], 1);
        assert_eq!(onward.unwrap_err(), "The thread is being moved already");

        moves.cancel("p", "a", 2).unwrap().unwrap();
        moves.store("p", "a", Event::WentBack, 3, |_| Ok(())).unwrap().unwrap();
        start(&moves, "b").unwrap();
        assert_eq!(moves.get("p", "a").unwrap(), None);
        assert!(!moves.forget("p", "b").unwrap());
        moves.cancel("p", "b", 4).unwrap().unwrap();
        moves.store("p", "b", Event::WentBack, 5, |_| Ok(())).unwrap().unwrap();
        assert!(moves.forget("p", "b").unwrap());
        assert_eq!(moves.list("p").unwrap(), []);
        start(&moves, "b").unwrap();
        assert_eq!(moves.projects().unwrap(), ["p"]);
    }

    #[test]
    fn a_move_goes_to_another_computer() {
        let same = moves().start("p", "a", place(None, "1"), place(None, "2"), vec![], 1);
        assert_eq!(same.unwrap_err(), "The thread is on that computer already");
    }

    #[test]
    fn the_switch_is_stored_with_what_goes_with_it_or_not_at_all() {
        let moves = moves();
        start(&moves, "a").unwrap();
        for event in [Event::Prepared, Event::Paused] {
            moves.store("p", "a", event, 2, |_| Ok(())).unwrap().unwrap();
        }
        let failed = moves.store("p", "a", Event::Copied, 3, |_| Err("no link".into()));
        assert_eq!(failed.unwrap_err(), "no link");
        assert_eq!(moves.get("p", "a").unwrap().unwrap().phase, Phase::Copying);

        moves.store("p", "a", Event::Copied, 3, |_| Ok(())).unwrap().unwrap();
        assert_eq!(moves.cancel("p", "a", 4).unwrap(), None);
        assert_eq!(moves.get("p", "a").unwrap().unwrap().phase, Phase::Continuing);
    }

    #[test]
    fn a_late_failure_is_not_noted() {
        let moves = moves();
        start(&moves, "a").unwrap();
        moves.failed("p", "a", Phase::Preparing, "offline", 5).unwrap();
        moves.failed("p", "a", Phase::Preparing, "still offline", 9).unwrap();
        let failing = |moves: &Moves| moves.get("p", "a").unwrap().unwrap().failing;
        let expected = Failing { since_ms: 5, error: "still offline".into() };
        assert_eq!(failing(&moves), Some(expected));
        moves.store("p", "a", Event::Prepared, 10, |_| Ok(())).unwrap();
        moves.failed("p", "a", Phase::Preparing, "late", 11).unwrap();
        assert_eq!(failing(&moves), None);
    }
}
