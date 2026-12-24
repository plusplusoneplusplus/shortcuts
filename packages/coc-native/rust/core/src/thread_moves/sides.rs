//! What each end of a move stores of it: whether the source's chats may run,
//! and how far the target is. A server stores it before it acts on it or
//! answers, and the changes are those of `coc-api-core`'s `thread_move`.
//!
//! While [`holds`] says so, no turn may start in a sandbox: the queue starts
//! none of its tasks and its timers wait.

use coc_api_core::thread_move::{
    source_after, source_may_run, target_after, Source, SourceCommand, Target, TargetCommand,
};
use serde::{Deserialize, Serialize};

use crate::dreams::now_millis;
use crate::sqlite::Database;
use crate::store::documents::Documents;

const COLLECTION: &str = "thread-moves-side";
const SOURCE: &str = "source";
const TARGET: &str = "target";
const PARCEL: &str = "parcel";

/// A move as one end knows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Row<State> {
    /// Empty when there is none (yet).
    sandbox: String,
    state: State,
}

/// [`Source`] as it is stored; `Free` is no row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum SourceRow {
    Held,
    Released,
    Closed,
}

impl SourceRow {
    fn rule(self) -> Source {
        match self {
            SourceRow::Held => Source::Held,
            SourceRow::Released => Source::Released,
            SourceRow::Closed => Source::Closed,
        }
    }
}

/// [`Target`] as it is stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum TargetRow {
    Empty,
    Ready,
    Running,
    Dropped,
}

impl TargetRow {
    fn rule(self) -> Target {
        match self {
            TargetRow::Empty => Target::Empty,
            TargetRow::Ready => Target::Ready,
            TargetRow::Running => Target::Running,
            TargetRow::Dropped => Target::Dropped,
        }
    }
}

/// The target's sandbox and how far it is.
pub struct TargetSide {
    pub sandbox: String,
    pub state: Target,
}

#[derive(Clone)]
pub struct Sides(Documents);

type Done<T> = Result<T, String>;

impl Sides {
    pub fn new(database: Database) -> Done<Self> {
        Documents::new(database, COLLECTION).map(Self).map_err(|error| error.to_string())
    }

    /// The source after `command`, stored.
    pub fn source(&self, of: &str, sandbox: &str, command: &SourceCommand) -> Done<Source> {
        self.step(|| {
            let state = self.source_state(of)?;
            if matches!((&state, command), (Source::Free, SourceCommand::Hold))
                && self.holds(sandbox)?
            {
                return Err("The thread is being moved already".into());
            }
            let state = source_after(state, command);
            let row = match &state {
                Source::Free => return Ok(state),
                Source::Held => SourceRow::Held,
                Source::Released => SourceRow::Released,
                Source::Closed => SourceRow::Closed,
            };
            self.write(SOURCE, of, &Row { sandbox: sandbox.to_owned(), state: row })?;
            Ok(state)
        })
    }

    /// Takes back a hold that was not answered yet: a chat had just started.
    pub fn not_held(&self, of: &str) -> Done<()> {
        self.0.delete(SOURCE, of).map(drop).map_err(|error| error.to_string())
    }

    pub fn source_state(&self, of: &str) -> Done<Source> {
        let row = self.read::<Row<SourceRow>>(SOURCE, of)?;
        Ok(row.map_or(Source::Free, |row| row.state.rule()))
    }

    /// Whether a move keeps the chats of `sandbox` from running.
    fn holds(&self, sandbox: &str) -> Done<bool> {
        let rows = self.0.list_cached(SOURCE).map_err(|error| error.to_string())?;
        for (_, row) in rows.iter().filter(|(_, row)| row.contains(sandbox)) {
            let row: Row<SourceRow> = parse(row)?;
            if row.sandbox == sandbox && !source_may_run(&row.state.rule()) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The target of the move, if this server heard of it.
    pub fn target(&self, of: &str) -> Done<Option<TargetSide>> {
        let row = self.read::<Row<TargetRow>>(TARGET, of)?;
        Ok(row.map(|row| TargetSide { sandbox: row.sandbox, state: row.state.rule() }))
    }

    /// Notes the sandbox made for the move.
    pub fn made(&self, of: &str, sandbox: &str) -> Done<()> {
        self.step(|| match self.target(of)? {
            Some(_) => Ok(()),
            None => {
                let row = Row { sandbox: sandbox.to_owned(), state: TargetRow::Empty };
                self.write(TARGET, of, &row)
            }
        })
    }

    /// The target after `command`, stored.
    pub fn target_does(&self, of: &str, command: &TargetCommand) -> Done<TargetSide> {
        self.step(|| {
            let known = self.target(of)?;
            let known =
                known.unwrap_or(TargetSide { sandbox: String::new(), state: Target::Empty });
            let next = TargetSide { state: target_after(known.state, command), ..known };
            let state = match &next.state {
                Target::Empty => TargetRow::Empty,
                Target::Ready => TargetRow::Ready,
                Target::Running => TargetRow::Running,
                Target::Dropped => TargetRow::Dropped,
            };
            self.write(TARGET, of, &Row { sandbox: next.sandbox.clone(), state })?;
            Ok(next)
        })
    }

    /// The parcel of the move may come from the server `from`.
    pub fn expect_parcel(&self, of: &str, from: &str) -> Done<()> {
        self.write(PARCEL, of, &from)
    }

    pub fn expects_parcel(&self, of: &str, from: &str) -> Done<bool> {
        Ok(self.read::<String>(PARCEL, of)?.is_some_and(|sender| sender == from))
    }

    fn read<T: for<'a> Deserialize<'a>>(&self, end: &str, of: &str) -> Done<Option<T>> {
        let row = self.0.get(end, of).map_err(|error| error.to_string())?;
        row.map(|row| parse(&row)).transpose()
    }

    fn write(&self, end: &str, of: &str, row: &impl Serialize) -> Done<()> {
        let row = serde_json::to_string(row).map_err(|error| error.to_string())?;
        self.0.put(end, of, &row, now_millis()).map_err(|error| error.to_string())
    }

    fn step<T>(&self, work: impl FnOnce() -> Done<T>) -> Done<T> {
        self.0.transaction_with(work).map_err(|error| error.to_string())?
    }
}

fn parse<T: for<'a> Deserialize<'a>>(row: &str) -> Done<T> {
    serde_json::from_str(row).map_err(|error| format!("A move can't be read: {error}"))
}

/// Whether a move keeps the chats of `workspace` from running here: they wait
/// for the other server, or run there by now.
pub fn holds(database: &Database, workspace: &str) -> Done<bool> {
    match workspace.strip_prefix("sandbox-") {
        Some(sandbox) => Sides::new(database.clone())?.holds(sandbox),
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sides() -> (Sides, Database) {
        let database = Database::open(":memory:", false).unwrap();
        (Sides::new(database.clone()).unwrap(), database)
    }

    #[test]
    fn the_source_waits_from_the_hold_until_it_is_released() {
        let (sides, database) = sides();
        let held = |of: &str| holds(&database, of).unwrap();
        assert!(!held("sandbox-a"));
        sides.source("m", "a", &SourceCommand::Hold).unwrap();
        assert!(held("sandbox-a"));
        assert!(!held("sandbox-ab") && !held("a"));
        let other = sides.source("n", "a", &SourceCommand::Hold).err().unwrap();
        assert_eq!(other, "The thread is being moved already");

        sides.source("m", "a", &SourceCommand::Release).unwrap();
        assert!(!held("sandbox-a"));
        // A hold that comes late holds nothing.
        assert!(matches!(sides.source("m", "a", &SourceCommand::Hold).unwrap(), Source::Released));
        assert!(!held("sandbox-a"));

        sides.source("n", "a", &SourceCommand::Hold).unwrap();
        assert!(matches!(sides.source("n", "a", &SourceCommand::Close).unwrap(), Source::Closed));
        assert!(matches!(sides.source("n", "a", &SourceCommand::Release).unwrap(), Source::Closed));
        assert!(held("sandbox-a"));
    }

    #[test]
    fn a_hold_nobody_heard_of_can_be_taken_back() {
        let (sides, database) = sides();
        sides.source("m", "a", &SourceCommand::Hold).unwrap();
        sides.not_held("m").unwrap();
        assert!(!holds(&database, "sandbox-a").unwrap());
        sides.source("m", "a", &SourceCommand::Hold).unwrap();
        assert!(holds(&database, "sandbox-a").unwrap());
    }

    #[test]
    fn a_dropped_target_never_runs_and_a_running_one_is_never_dropped() {
        let (sides, _) = sides();
        // The drop came before the sandbox was asked for.
        sides.target_does("m", &TargetCommand::Drop).unwrap();
        sides.made("m", "b").unwrap();
        for command in [TargetCommand::Take, TargetCommand::Continue] {
            assert!(matches!(sides.target_does("m", &command).unwrap().state, Target::Dropped));
        }

        sides.made("n", "b").unwrap();
        assert!(matches!(
            sides.target_does("n", &TargetCommand::Continue).unwrap().state,
            Target::Empty
        ));
        sides.target_does("n", &TargetCommand::Take).unwrap();
        sides.target_does("n", &TargetCommand::Continue).unwrap();
        let after = sides.target_does("n", &TargetCommand::Drop).unwrap();
        assert!(matches!(after.state, Target::Running));
        assert_eq!(after.sandbox, "b");
    }

    #[test]
    fn a_parcel_is_taken_only_from_the_server_it_was_asked_of() {
        let (sides, _) = sides();
        sides.expect_parcel("m", "there").unwrap();
        assert!(sides.expects_parcel("m", "there").unwrap());
        assert!(!sides.expects_parcel("m", "elsewhere").unwrap());
        assert!(!sides.expects_parcel("n", "there").unwrap());
    }
}
