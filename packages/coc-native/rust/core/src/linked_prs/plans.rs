//! The plans of linked pull requests as they are stored: one JSON record per
//! plan in the shared `documents` table, by project.

use serde::{Deserialize, Serialize};

use super::{check_plan, PartState, PlannedPart};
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
    /// The project chat that proposed it, which hears how it goes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    /// The [`news`](Plan::news) that chat got last, and how many it got.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub told: Option<String>,
    #[serde(default)]
    pub times_told: u32,
}

impl Plan {
    /// What the user has to know now: that every part has merged, or which
    /// ones are stuck.
    pub fn news(&self) -> Option<String> {
        let title = |part: &PlanPart| match &part.pull_request {
            Some(url) => format!("[{}]({url})", part.title),
            None => part.title.clone(),
        };
        let list = |lines: Vec<String>| lines.join("\n");
        if self.parts.iter().all(|part| part.merged) {
            let parts = self.parts.iter().map(|part| format!("- {}", title(part)));
            let count = self.parts.len();
            return Some(format!(
                "All {count} linked pull requests of \"{}\" have merged into {}:\n\n{}",
                self.title,
                self.main_branch,
                list(parts.collect())
            ));
        }
        let stuck = self.parts.iter().filter_map(|part| {
            part.stuck_reason().map(|reason| format!("- {}: {reason}", title(part)))
        });
        let stuck: Vec<String> = stuck.collect();
        (!stuck.is_empty()).then(|| {
            format!(
                "Linked pull requests of \"{}\" are stuck. Try again or stop them on the project \
                 page.\n\n{}",
                self.title,
                list(stuck)
            )
        })
    }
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
    /// What the last pass found, for the project page.
    #[serde(default)]
    pub state: PartState,
    /// The address of its pull request, once it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<String>,
    /// Its thread can't work any more.
    #[serde(default)]
    pub lost: bool,
    /// The last push of its moved commits, until GitHub shows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pushed: Option<Pushed>,
}

/// GitHub goes on answering with the old commit for a moment after a push.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pushed {
    /// The pull request's tip before the push, and after it.
    pub before: String,
    pub head: String,
}

impl PlanPart {
    /// Why the part is stuck; `None` when it is not.
    pub fn stuck_reason(&self) -> Option<&str> {
        let closed = || (self.state == PartState::Stuck).then_some("Its pull request was closed.");
        self.stuck.as_deref().or_else(closed)
    }

    /// Lets a stuck part go on: with a new thread where its own can't, or where
    /// the user closed its pull request, else with a new round of asking.
    fn try_again(&mut self) {
        if self.stuck_reason().is_none() {
            return;
        }
        if self.lost || self.stuck.is_none() {
            let PlanPart { id, title, brief, builds_on, .. } = std::mem::take(self);
            *self = PlanPart { id, title, brief, builds_on, ..PlanPart::default() };
        } else {
            (self.stuck, self.asked, self.state) = (None, None, PartState::Working);
        }
    }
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

    /// Whether `thread` works on a part of an open plan.
    pub fn has_thread(&self, thread: &str) -> Result<bool, String> {
        for project in self.projects()? {
            let plans = self.list(&project)?;
            let mut parts = plans.iter().flat_map(|plan| &plan.parts);
            if parts.any(|part| part.thread.as_deref() == Some(thread)) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Changes one part, last read as `was`. An error when the user has let it
    /// go on or stopped the plan since: what was found out is then outdated.
    pub fn change_part(
        &self,
        project: &str,
        id: &str,
        was: &PlanPart,
        now_ms: i64,
        change: impl FnOnce(&mut PlanPart),
    ) -> Result<(), String> {
        self.with_part(project, id, &was.id, now_ms, |part| {
            if part != was {
                return Err("It was changed in the meantime".into());
            }
            change(part);
            Ok(())
        })
    }

    /// The user lets a stuck part go on.
    pub fn try_again(
        &self,
        project: &str,
        id: &str,
        part: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        self.with_part(project, id, part, now_ms, |part| {
            part.try_again();
            Ok(())
        })
    }

    /// Notes what the plan's chat was told last; `None` once that is over.
    pub fn told(
        &self,
        project: &str,
        id: &str,
        news: Option<String>,
        now_ms: i64,
    ) -> Result<(), String> {
        self.step(|| {
            let mut plan = self.get(project, id)?.ok_or("The plan was stopped")?;
            plan.times_told += u32::from(news.is_some());
            plan.told = news;
            self.put(project, &plan, now_ms)
        })
    }

    /// Forgets the plan. Its threads and pull requests stay as they are.
    pub fn remove(&self, project: &str, id: &str) -> Result<(), String> {
        self.0.delete(project, id).map(drop).map_err(|error| error.to_string())
    }

    fn with_part(
        &self,
        project: &str,
        id: &str,
        part: &str,
        now_ms: i64,
        change: impl FnOnce(&mut PlanPart) -> Result<(), String>,
    ) -> Result<(), String> {
        self.step(|| {
            let mut plan = self.get(project, id)?.ok_or("The plan was stopped")?;
            let found = plan.parts.iter_mut().find(|found| found.id == part);
            change(found.ok_or_else(|| format!("The plan has no part {part}"))?)?;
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
