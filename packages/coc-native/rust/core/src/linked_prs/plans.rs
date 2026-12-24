//! The plans of linked pull requests as they are stored: one JSON record per
//! plan in the shared `documents` table, by project.

use serde::{Deserialize, Serialize};

use super::{check_plan, PlannedPart};
use crate::sqlite::Database;
use crate::store::documents::Documents;

const COLLECTION: &str = "linked-pr-plans";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub id: String,
    pub title: String,
    pub repo_url: String,
    /// The branch every part merges into in the end.
    pub main_branch: String,
    /// In the order they merge.
    pub parts: Vec<PlanPart>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPart {
    pub id: String,
    pub title: String,
    /// What its thread is asked to do.
    pub brief: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builds_on: Option<String>,
    /// Its thread's id, stored before the thread is made: asked again after a
    /// stop, the same thread starts and not a second one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The part its branch was last put on; `None` is main.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sits_on: Option<String>,
    /// The commit its own commits follow, once it is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_from: Option<String>,
    #[serde(default)]
    pub merged: bool,
    /// Why it gave up; the user decides how it goes on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stuck: Option<String>,
    /// What its thread was last asked to put right, and how often in a row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked: Option<Asked>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Asked {
    pub about: String,
    pub times: u32,
}

/// [`check_plan`] for the parts of a plan that is not stored yet.
pub fn check_parts(parts: &[PlanPart]) -> Result<(), String> {
    let planned = parts.iter().map(|part| PlannedPart {
        id: part.id.clone(),
        title: part.title.clone(),
        builds_on: part.builds_on.clone(),
    });
    check_plan(&planned.collect::<Vec<_>>())
}

#[derive(Clone)]
pub struct Plans(Documents);

impl Plans {
    pub fn new(database: Database) -> Result<Self, String> {
        Documents::new(database, COLLECTION).map(Self).map_err(|error| error.to_string())
    }

    /// Stores a new plan, if it holds.
    pub fn add(&self, project: &str, plan: &Plan, now_ms: i64) -> Result<(), String> {
        check_parts(&plan.parts)?;
        self.step(|| {
            if self.get(project, &plan.id)?.is_some() {
                return Err(format!("There is already a plan {}", plan.id));
            }
            self.put(project, plan, now_ms)
        })
    }

    pub fn get(&self, project: &str, id: &str) -> Result<Option<Plan>, String> {
        let stored = self.0.get(project, id).map_err(|error| error.to_string())?;
        stored.map(|text| read(id, &text)).transpose()
    }

    pub fn list(&self, project: &str) -> Result<Vec<Plan>, String> {
        let stored = self.0.list(project).map_err(|error| error.to_string())?;
        stored.iter().map(|(id, text)| read(id, text)).collect()
    }

    /// The projects that have plans.
    pub fn projects(&self) -> Result<Vec<String>, String> {
        self.0.list_workspace_ids().map_err(|error| error.to_string())
    }

    /// Changes one part as it is stored now; an error when it is gone.
    pub fn change_part(
        &self,
        project: &str,
        id: &str,
        part: &str,
        now_ms: i64,
        change: impl FnOnce(&mut PlanPart),
    ) -> Result<(), String> {
        self.step(|| {
            let mut plan = self.get(project, id)?.ok_or_else(|| format!("No plan {id}"))?;
            let found = plan.parts.iter_mut().find(|found| found.id == part);
            change(found.ok_or_else(|| format!("Plan {id} has no part {part}"))?);
            self.put(project, &plan, now_ms)
        })
    }

    fn step<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.0.transaction_with(work).map_err(|error| error.to_string())?
    }

    fn put(&self, project: &str, plan: &Plan, now_ms: i64) -> Result<(), String> {
        let text = serde_json::to_string(plan).map_err(|error| error.to_string())?;
        self.0.put(project, &plan.id, &text, now_ms).map_err(|error| error.to_string())
    }
}

fn read(id: &str, text: &str) -> Result<Plan, String> {
    serde_json::from_str(text).map_err(|error| format!("Plan {id} can't be read: {error}"))
}
