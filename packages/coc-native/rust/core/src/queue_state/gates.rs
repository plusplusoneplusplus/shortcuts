//! The repository gates: for each repository, the implement-plan chain whose
//! tasks may run there, with the chain's PR progress (baseline and end
//! commits, the commit range, submission status, PR link). forge's
//! `TaskQueueManager` reads and records them through [`TaskQueueState`]; a
//! pick lets only the gated chain's tasks through.
//!
//! The records keep JavaScript object semantics, because the manager hands
//! them out and persists them as JSON: [`RepoGate::keys`] is the object's own
//! keys in order. An update names its keys and merges like `Object.assign`: a
//! named key is set (appended to `keys` when new), a named key without a
//! value is kept but cleared, as assigning `undefined` does. The collection
//! keeps `Map` order: a restored repository keeps its place, a re-activated
//! one goes last. Pinned to the TypeScript it replaced by
//! `tests/fixtures/queue_gates/golden.json`.
//!
//! [`TaskQueueState`]: super::TaskQueueState

use crate::ralph::json::Js;

/// A key of a gate record, named as the JavaScript object spells it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateField {
    ChainId,
    ImplementTaskId,
    ImplementProcessId,
    TaskKind,
    BaselineSha,
    EndSha,
    CommitShas,
    Outcome,
    SubmissionStatus,
    PrUrl,
    PrNumber,
    Reason,
}

impl GateField {
    pub const ALL: [GateField; 12] = [
        GateField::ChainId,
        GateField::ImplementTaskId,
        GateField::ImplementProcessId,
        GateField::TaskKind,
        GateField::BaselineSha,
        GateField::EndSha,
        GateField::CommitShas,
        GateField::Outcome,
        GateField::SubmissionStatus,
        GateField::PrUrl,
        GateField::PrNumber,
        GateField::Reason,
    ];

    pub fn name(self) -> &'static str {
        match self {
            GateField::ChainId => "chainId",
            GateField::ImplementTaskId => "implementTaskId",
            GateField::ImplementProcessId => "implementProcessId",
            GateField::TaskKind => "taskKind",
            GateField::BaselineSha => "baselineSha",
            GateField::EndSha => "endSha",
            GateField::CommitShas => "commitShas",
            GateField::Outcome => "outcome",
            GateField::SubmissionStatus => "submissionStatus",
            GateField::PrUrl => "prUrl",
            GateField::PrNumber => "prNumber",
            GateField::Reason => "reason",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|f| f.name() == name)
    }
}

/// forge's `PrGateChainMetadata` without the chain id: what the chain has
/// recorded so far. The string-valued fields stay strings (`taskKind`
/// `pr-submit`, `outcome` `commits-recorded`/`no-commits`, `submissionStatus`
/// `pending`/`submitted`/`failed`): persisted records are restored as stored.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrGateProgress {
    /// Process of the original implement task, for PR record updates.
    pub implement_process_id: Option<String>,
    pub task_kind: Option<String>,
    pub baseline_sha: Option<String>,
    pub end_sha: Option<String>,
    pub commit_shas: Option<Vec<String>>,
    pub outcome: Option<String>,
    pub submission_status: Option<String>,
    pub pr_url: Option<String>,
    pub pr_number: Option<f64>,
    pub reason: Option<String>,
}

impl PrGateProgress {
    /// Copy `field` from `from` (the chain and task ids are not progress).
    fn assign(&mut self, from: &PrGateProgress, field: GateField) {
        match field {
            GateField::ChainId | GateField::ImplementTaskId => {}
            GateField::ImplementProcessId => {
                self.implement_process_id = from.implement_process_id.clone()
            }
            GateField::TaskKind => self.task_kind = from.task_kind.clone(),
            GateField::BaselineSha => self.baseline_sha = from.baseline_sha.clone(),
            GateField::EndSha => self.end_sha = from.end_sha.clone(),
            GateField::CommitShas => self.commit_shas = from.commit_shas.clone(),
            GateField::Outcome => self.outcome = from.outcome.clone(),
            GateField::SubmissionStatus => self.submission_status = from.submission_status.clone(),
            GateField::PrUrl => self.pr_url = from.pr_url.clone(),
            GateField::PrNumber => self.pr_number = from.pr_number,
            GateField::Reason => self.reason = from.reason.clone(),
        }
    }

    fn has(&self, field: GateField) -> bool {
        match field {
            GateField::ChainId | GateField::ImplementTaskId => true,
            GateField::ImplementProcessId => self.implement_process_id.is_some(),
            GateField::TaskKind => self.task_kind.is_some(),
            GateField::BaselineSha => self.baseline_sha.is_some(),
            GateField::EndSha => self.end_sha.is_some(),
            GateField::CommitShas => self.commit_shas.is_some(),
            GateField::Outcome => self.outcome.is_some(),
            GateField::SubmissionStatus => self.submission_status.is_some(),
            GateField::PrUrl => self.pr_url.is_some(),
            GateField::PrNumber => self.pr_number.is_some(),
            GateField::Reason => self.reason.is_some(),
        }
    }
}

/// forge's `RepoGateState`: the chain allowed through a repository's queue.
#[derive(Clone, Debug, PartialEq)]
pub struct RepoGate {
    pub chain_id: String,
    /// The chain's first task, whose execution defines the PR commit range.
    pub implement_task_id: String,
    pub progress: PrGateProgress,
    /// The record's own keys in order; a key may be present without a value.
    pub keys: Vec<GateField>,
}

impl RepoGate {
    /// A gate as activation creates it: `{ chainId, implementTaskId }`.
    pub fn new(chain_id: &str, implement_task_id: &str) -> Self {
        Self {
            chain_id: chain_id.to_owned(),
            implement_task_id: implement_task_id.to_owned(),
            progress: PrGateProgress::default(),
            keys: vec![GateField::ChainId, GateField::ImplementTaskId],
        }
    }

    /// The gate as forge's `RepoGateState` record; a key without a value is
    /// left out.
    pub fn to_record(&self) -> Js {
        let mut record = Js::obj(vec![]);
        for key in &self.keys {
            let p = &self.progress;
            let text = |text: &Option<String>| Js::opt_str(text.as_deref());
            let value = match key {
                GateField::ChainId => Js::str(&*self.chain_id),
                GateField::ImplementTaskId => Js::str(&*self.implement_task_id),
                GateField::ImplementProcessId => text(&p.implement_process_id),
                GateField::TaskKind => text(&p.task_kind),
                GateField::BaselineSha => text(&p.baseline_sha),
                GateField::EndSha => text(&p.end_sha),
                GateField::CommitShas => p
                    .commit_shas
                    .as_ref()
                    .map_or(Js::Undef, |shas| Js::Arr(shas.iter().map(Js::str).collect())),
                GateField::Outcome => text(&p.outcome),
                GateField::SubmissionStatus => text(&p.submission_status),
                GateField::PrUrl => text(&p.pr_url),
                GateField::PrNumber => Js::opt_num(p.pr_number),
                GateField::Reason => text(&p.reason),
            };
            if value != Js::Undef {
                record.set(key.name(), value);
            }
        }
        record
    }

    /// The gate of a stored record; `None` when it names no chain or task.
    pub fn from_record(record: &Js) -> Option<Self> {
        let text = |key: GateField| match record.get(key.name()) {
            Some(Js::Str(text)) => Some(text.clone()),
            _ => None,
        };
        let RepoGateUpdate { progress, keys } = RepoGateUpdate::from_record(record);
        Some(Self {
            chain_id: text(GateField::ChainId)?,
            implement_task_id: text(GateField::ImplementTaskId)?,
            progress,
            keys,
        })
    }

    /// Keys without duplicates, then every field with a value the keys
    /// missed, in field order.
    fn normalize_keys(&mut self) {
        // A listed key without a value stays (assigned `undefined`); an
        // unlisted one is added only when it has a value.
        let mut keys: Vec<GateField> = Vec::with_capacity(GateField::ALL.len());
        for key in std::mem::take(&mut self.keys) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        for key in GateField::ALL {
            if !keys.contains(&key) && self.progress.has(key) {
                keys.push(key);
            }
        }
        self.keys = keys;
    }
}

/// Whether `key` joins a record's keys only when it has a value.
fn keys_only(key: GateField) -> bool {
    !matches!(key, GateField::ChainId | GateField::ImplementTaskId)
}

/// A partial record merged into a gate: the keys it names, in order, and
/// their values (a named key without a value clears the field).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RepoGateUpdate {
    pub progress: PrGateProgress,
    pub keys: Vec<GateField>,
}

impl RepoGateUpdate {
    /// The update that assigns every field `record` has.
    pub fn from_record(record: &Js) -> Self {
        let text = |key: GateField| match record.get(key.name()) {
            Some(Js::Str(text)) => Some(text.clone()),
            _ => None,
        };
        let commit_shas = match record.get(GateField::CommitShas.name()) {
            Some(Js::Arr(shas)) => Some(shas.iter().map(Js::js_string).collect()),
            _ => None,
        };
        let pr_number = match record.get(GateField::PrNumber.name()) {
            Some(Js::Num(number)) => Some(*number),
            _ => None,
        };
        Self {
            progress: PrGateProgress {
                implement_process_id: text(GateField::ImplementProcessId),
                task_kind: text(GateField::TaskKind),
                baseline_sha: text(GateField::BaselineSha),
                end_sha: text(GateField::EndSha),
                commit_shas,
                outcome: text(GateField::Outcome),
                submission_status: text(GateField::SubmissionStatus),
                pr_url: text(GateField::PrUrl),
                pr_number,
                reason: text(GateField::Reason),
            },
            keys: record
                .js_entries()
                .into_iter()
                .filter_map(|(key, _)| GateField::from_name(key))
                .collect(),
        }
    }
}

/// The active gates in `Map` insertion order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RepoGates {
    gates: Vec<(String, RepoGate)>,
}

impl RepoGates {
    fn position(&self, repo_id: &str) -> Option<usize> {
        self.gates.iter().position(|(r, _)| r == repo_id)
    }

    pub fn get(&self, repo_id: &str) -> Option<&RepoGate> {
        self.gates.iter().find(|(r, _)| r == repo_id).map(|(_, g)| g)
    }

    /// `(repoId, gate)` in insertion order.
    pub fn entries(&self) -> &[(String, RepoGate)] {
        &self.gates
    }

    /// `(repoId, chainId)` of every gate, as a pick reads them.
    pub fn chains(&self) -> Vec<(String, String)> {
        self.gates.iter().map(|(r, g)| (r.clone(), g.chain_id.clone())).collect()
    }

    /// Put `gate` in place, as startup hydration does: a repository that has
    /// one keeps its position. Keys are deduplicated and complete.
    pub fn restore(&mut self, repo_id: &str, mut gate: RepoGate) {
        gate.normalize_keys();
        match self.position(repo_id) {
            Some(i) => self.gates[i].1 = gate,
            None => self.gates.push((repo_id.to_owned(), gate)),
        }
    }

    /// Gate `repo_id` for `chain_id`, first task `implement_task_id`, unless
    /// it already has a gate or either id is empty. The new gate, if any.
    pub fn activate(
        &mut self,
        repo_id: &str,
        chain_id: &str,
        implement_task_id: &str,
    ) -> Option<RepoGate> {
        if repo_id.is_empty() || chain_id.is_empty() || self.position(repo_id).is_some() {
            return None;
        }
        let gate = RepoGate::new(chain_id, implement_task_id);
        self.gates.push((repo_id.to_owned(), gate.clone()));
        Some(gate)
    }

    /// Merge `update` into the repository's gate when it is `chain_id`'s and,
    /// given `implement_task_id`, that task's. The gate after the merge, if it
    /// matched: a match is a change even when no value differs.
    pub fn update(
        &mut self,
        repo_id: &str,
        chain_id: &str,
        implement_task_id: Option<&str>,
        update: &RepoGateUpdate,
    ) -> Option<RepoGate> {
        let i = self.position(repo_id)?;
        let gate = &mut self.gates[i].1;
        if gate.chain_id != chain_id
            || implement_task_id.is_some_and(|t| gate.implement_task_id != t)
        {
            return None;
        }
        for &key in &update.keys {
            if !keys_only(key) {
                continue;
            }
            gate.progress.assign(&update.progress, key);
            if !gate.keys.contains(&key) {
                gate.keys.push(key);
            }
        }
        Some(gate.clone())
    }

    /// Remove the repository's gate, if `chain_id` (when given) is its chain.
    /// The released gate, if any.
    pub fn release(&mut self, repo_id: &str, chain_id: Option<&str>) -> Option<RepoGate> {
        let i = self.position(repo_id)?;
        if chain_id.is_some_and(|c| self.gates[i].1.chain_id != c) {
            return None;
        }
        Some(self.gates.remove(i).1)
    }

    pub fn clear(&mut self) {
        self.gates.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(keys: &[GateField], progress: PrGateProgress) -> RepoGateUpdate {
        RepoGateUpdate { progress, keys: keys.to_vec() }
    }

    #[test]
    fn activation_needs_ids_and_a_free_repository() {
        let mut gates = RepoGates::default();
        assert_eq!(gates.activate("", "c", "t"), None);
        assert_eq!(gates.activate("r", "", "t"), None);
        assert_eq!(gates.activate("r", "c", "t"), Some(RepoGate::new("c", "t")));
        assert_eq!(gates.activate("r", "d", "u"), None);
        assert_eq!(gates.chains(), [("r".to_owned(), "c".to_owned())]);
    }

    #[test]
    fn updates_merge_like_object_assign() {
        let mut gates = RepoGates::default();
        gates.activate("r", "c", "t");
        let set = PrGateProgress { reason: Some("x".into()), ..Default::default() };
        assert_eq!(
            gates.update("r", "c", Some("other"), &update(&[GateField::Reason], set.clone())),
            None
        );
        assert_eq!(gates.update("r", "d", None, &update(&[GateField::Reason], set.clone())), None);
        let gate = gates.update("r", "c", None, &update(&[GateField::Reason], set)).unwrap();
        assert_eq!(gate.progress.reason.as_deref(), Some("x"));
        // Naming a key without a value clears it and keeps the key.
        let cleared = update(&[GateField::Reason, GateField::EndSha], PrGateProgress::default());
        let gate = gates.update("r", "c", Some("t"), &cleared).unwrap();
        assert_eq!(gate.progress.reason, None);
        assert_eq!(
            gate.keys,
            [GateField::ChainId, GateField::ImplementTaskId, GateField::Reason, GateField::EndSha]
        );
        // The chain and task ids are not updated.
        let gate = gates.update("r", "c", None, &update(&[GateField::ChainId], Default::default()));
        assert_eq!(gate.unwrap().chain_id, "c");
    }

    #[test]
    fn restore_keeps_position_and_completes_keys() {
        let mut gates = RepoGates::default();
        gates.activate("a", "c1", "t1");
        gates.activate("b", "c2", "t2");
        let mut gate = RepoGate::new("c3", "t3");
        gate.progress.pr_number = Some(3.0);
        gate.keys = vec![GateField::Reason, GateField::ImplementTaskId, GateField::Reason];
        gates.restore("a", gate);
        let (repo, restored) = &gates.entries()[0];
        assert_eq!(repo, "a");
        assert_eq!(
            restored.keys,
            [
                GateField::Reason,
                GateField::ImplementTaskId,
                GateField::ChainId,
                GateField::PrNumber
            ]
        );
    }

    #[test]
    fn release_checks_the_chain_and_reactivation_goes_last() {
        let mut gates = RepoGates::default();
        gates.activate("a", "c1", "t1");
        gates.activate("b", "c2", "t2");
        assert_eq!(gates.release("a", Some("c2")), None);
        assert_eq!(gates.release("z", None), None);
        assert_eq!(gates.release("a", Some("c1")), Some(RepoGate::new("c1", "t1")));
        gates.activate("a", "c3", "t3");
        let order: Vec<&str> = gates.entries().iter().map(|(r, _)| r.as_str()).collect();
        assert_eq!(order, ["b", "a"]);
        gates.clear();
        assert!(gates.entries().is_empty());
    }

    #[test]
    fn field_names_round_trip() {
        for field in GateField::ALL {
            assert_eq!(GateField::from_name(field.name()), Some(field));
        }
        assert_eq!(GateField::from_name("autoMerge"), None);
    }
}
