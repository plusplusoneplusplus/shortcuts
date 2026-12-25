//! The pull requests that a repo's reviewers are tested on, as the user picked
//! them: one JSON record per repo in the shared `documents` table.

use serde::{Deserialize, Serialize};

use super::history::{Bug, Merged};
use crate::sqlite::Database;
use crate::store::documents::Documents;

const COLLECTION: &str = "review-test-cases";
const ID: &str = "cases";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Cases {
    /// A reviewer should find these.
    pub bugs: Vec<Bug>,
    /// Pull requests without a known bug: what a reviewer finds there is likely
    /// a false alarm.
    pub clean: Vec<Merged>,
}

/// `origin`: the repo, the same for each of its clones.
pub fn get(database: &Database, origin: &str) -> Result<Cases, String> {
    let stored = documents(database)?.get(origin, ID).map_err(|error| error.to_string())?;
    let Some(stored) = stored else { return Ok(Cases::default()) };
    serde_json::from_str(&stored).map_err(|error| format!("The stored test cases: {error}"))
}

pub fn put(database: &Database, origin: &str, cases: &Cases, now_ms: i64) -> Result<(), String> {
    let text = serde_json::to_string(cases).map_err(|error| error.to_string())?;
    let documents = documents(database)?;
    documents.put(origin, ID, &text, now_ms).map_err(|error| error.to_string())
}

pub(super) fn documents(database: &Database) -> Result<Documents, String> {
    Documents::new(database.clone(), COLLECTION).map_err(|error| error.to_string())
}
