//! The dangerous-command guard of a chat turn that runs here: every shell
//! command a provider asks permission for is checked against the built-in
//! rules (`coc_native_core::dangerous_command`), and one that matches runs only
//! when the user allows it. Node's `agents/dangerous-command-guard.ts` and
//! `executors/dangerous-command-guard-wiring.ts`.
//!
//! A command is never logged or stored: it can hold secrets. The audit trail
//! ([`Event::Guarded`]) names the rule and the decision.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::agent_rules;
use coc_native_core::dangerous_command::{match_command, match_layers, DangerousCommandMatch};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::chat_turns::Event;

/// How many chats' approvals are remembered.
const MAX_CHATS: usize = 200;

/// What the user said about one command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    ApproveOnce,
    /// This, and whatever the same rule stops later in the chat.
    ApproveSession,
    Deny,
}

impl Decision {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::ApproveOnce => "approve-once",
            Self::ApproveSession => "approve-session",
            Self::Deny => "deny",
        }
    }
}

/// Asks the user, on an `ask_user` card of the chat.
#[async_trait]
pub trait Approver: Send + Sync {
    /// `request` is Node's `AskUserDangerousCommandApproval`.
    async fn ask(&self, request: &Value) -> Result<Decision, String>;
}

/// Chats with the rules they approved, the oldest first.
type Approved = VecDeque<(String, HashSet<String>)>;

/// The rules each chat approved for its session, or its tools
/// ([`crate::own_turn_tools`]). One of each for the whole server: they outlive a
/// turn.
#[derive(Clone, Default)]
pub struct Approvals(Arc<Mutex<Approved>>);

impl Approvals {
    fn lock(&self) -> MutexGuard<'_, Approved> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn has(&self, chat: &str, rule: &str) -> bool {
        self.lock().iter().any(|(id, rules)| id == chat && rules.contains(rule))
    }

    pub(crate) fn add(&self, chat: &str, rule: &str) {
        let mut chats = self.lock();
        if let Some((_, rules)) = chats.iter_mut().find(|(id, _)| id == chat) {
            rules.insert(rule.to_owned());
            return;
        }
        if chats.len() == MAX_CHATS {
            chats.pop_front();
        }
        chats.push_back((chat.to_owned(), HashSet::from([rule.to_owned()])));
    }

    /// The chat was deleted.
    pub fn forget(&self, chat: &str) {
        self.lock().retain(|(id, _)| id != chat);
    }
}

/// The guard of one turn.
#[derive(Clone)]
pub struct Guard {
    /// [`crate::chat_turns::Settings::guard_commands`]; off lets everything by.
    pub enabled: bool,
    pub chat: String,
    pub approvals: Approvals,
    /// `None` when nobody can answer: a command that matches is refused.
    pub approver: Option<Arc<dyn Approver>>,
    pub events: mpsc::UnboundedSender<Event>,
    /// Cancelled once the turn is stopped: from then on nothing that matches
    /// may run, whatever the user approved or approves.
    pub stop: CancellationToken,
}

impl Guard {
    /// Whether `command` may run; otherwise what to tell the model. Waits for
    /// the user when a rule matches.
    pub async fn check(&self, command: &str) -> Result<(), String> {
        self.screen(command, match_command).await
    }

    /// [`Self::check`] for a command that may be a shell wrapper (`bash -lc
    /// '<script>'`, PowerShell, `cmd /c`), as Codex reports them: every
    /// layer is matched, and the user is asked about the whole command.
    /// Node's `layeredMatcher`.
    pub async fn check_wrapped(&self, command: &str) -> Result<(), String> {
        self.screen(command, match_layers).await
    }

    async fn screen(
        &self,
        command: &str,
        matcher: fn(&str) -> Option<DangerousCommandMatch>,
    ) -> Result<(), String> {
        if !self.enabled || command.trim().is_empty() {
            return Ok(());
        }
        let Some(rule) = matcher(command) else { return Ok(()) };
        let stopped = self.stop.is_cancelled();
        let remembered =
            !stopped && self.approver.is_some() && self.approvals.has(&self.chat, &rule.rule_id);
        let answer = match &self.approver {
            None => Js::Undef,
            Some(_) if stopped => Js::str("error"),
            Some(_) if remembered => Js::str(Decision::ApproveSession.as_str()),
            Some(approver) => {
                let request = json!({
                    "kind": "dangerous-command",
                    "command": command,
                    "ruleId": rule.rule_id,
                    "description": rule.description,
                    "matchedSegment": rule.matched_segment,
                });
                let said = tokio::select! {
                    biased;
                    () = self.stop.cancelled() => Err("the turn was stopped".to_owned()),
                    said = approver.ask(&request) => said,
                };
                match said {
                    Ok(decision) => {
                        if decision == Decision::ApproveSession {
                            self.approvals.add(&self.chat, &rule.rule_id);
                        }
                        Js::str(decision.as_str())
                    }
                    Err(_) => Js::str("error"),
                }
            }
        };
        let verdict = agent_rules::guard::verdict(&Js::obj(vec![
            (
                "match",
                Js::obj(vec![
                    ("ruleId", Js::str(&rule.rule_id)),
                    ("description", Js::str(&rule.description)),
                    ("matchedSegment", Js::str(&rule.matched_segment)),
                ]),
            ),
            ("answer", answer),
        ]));
        let _ = self.events.send(Event::Guarded(json!({
            "ruleId": rule.rule_id,
            "decision": verdict.prop("audit").js_string(),
            "timestamp": iso_from_millis(now_millis()),
            "fromSessionApproval": remembered,
        })));
        let result = verdict.prop("result");
        if result.prop("allowed").truthy() {
            Ok(())
        } else {
            Err(result.prop("denialMessage").js_string())
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Gives the same answer to everything, and keeps what it was asked.
    pub(crate) struct Answers(pub Result<Decision, String>, pub Mutex<Vec<Value>>);

    #[async_trait]
    impl Approver for Answers {
        async fn ask(&self, request: &Value) -> Result<Decision, String> {
            self.1.lock().unwrap().push(request.clone());
            self.0.clone()
        }
    }

    type Events = mpsc::UnboundedReceiver<Event>;

    fn guard(answer: Option<Result<Decision, String>>) -> (Guard, Option<Arc<Answers>>, Events) {
        let answers = answer.map(|answer| Arc::new(Answers(answer, Mutex::default())));
        let (events, sent) = mpsc::unbounded_channel();
        let guard = Guard {
            enabled: true,
            chat: "chat".into(),
            approvals: Approvals::default(),
            approver: answers.clone().map(|answers| answers as Arc<dyn Approver>),
            events,
            stop: CancellationToken::new(),
        };
        (guard, answers, sent)
    }

    fn audit(events: &mut Events) -> (String, bool) {
        let Ok(Event::Guarded(record)) = events.try_recv() else { panic!("no audit record") };
        assert!(!record.to_string().contains("rm -rf"), "{record}");
        (
            record["decision"].as_str().unwrap().to_owned(),
            record["fromSessionApproval"].as_bool().unwrap(),
        )
    }

    const DANGEROUS: &str = "cd / && rm -rf /";

    #[tokio::test]
    async fn only_a_command_that_matches_is_asked_about() {
        let (mut guard, answers, mut events) = guard(Some(Ok(Decision::Deny)));
        assert_eq!(guard.check("ls -la").await, Ok(()));
        assert_eq!(guard.check("  ").await, Ok(()));
        assert!(events.try_recv().is_err());
        let refused = guard.check(DANGEROUS).await.unwrap_err();
        assert!(refused.contains("The user denied it."), "{refused}");
        assert_eq!(audit(&mut events), ("denied".into(), false));
        let asked = answers.unwrap().1.lock().unwrap().clone();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["command"], DANGEROUS);
        assert_eq!(asked[0]["kind"], "dangerous-command");
        guard.enabled = false;
        assert_eq!(guard.check(DANGEROUS).await, Ok(()));
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn an_approval_for_the_session_is_asked_for_once_in_the_chat() {
        let (mut guard, answers, mut events) = guard(Some(Ok(Decision::ApproveSession)));
        for remembered in [false, true] {
            assert_eq!(guard.check(DANGEROUS).await, Ok(()));
            assert_eq!(audit(&mut events), ("approved-session".into(), remembered));
        }
        let count = || answers.as_ref().unwrap().1.lock().unwrap().len();
        assert_eq!(count(), 1);
        guard.chat = "other".into();
        guard.check(DANGEROUS).await.unwrap();
        assert_eq!(count(), 2);
        guard.approvals.forget("other");
        guard.check(DANGEROUS).await.unwrap();
        assert_eq!(count(), 3);
        // Nobody to answer: an approval from before does not count either.
        guard.approver = None;
        let refused = guard.check(DANGEROUS).await.unwrap_err();
        assert!(refused.contains("not interactive"), "{refused}");
    }

    #[tokio::test]
    async fn once_is_once_and_a_failed_question_refuses() {
        let (once, answers, mut events) = guard(Some(Ok(Decision::ApproveOnce)));
        once.check(DANGEROUS).await.unwrap();
        once.check(DANGEROUS).await.unwrap();
        assert_eq!(answers.unwrap().1.lock().unwrap().len(), 2);
        assert_eq!(audit(&mut events), ("approved-once".into(), false));
        let (failing, _, mut events) = guard(Some(Err("gone".into())));
        let refused = failing.check(DANGEROUS).await.unwrap_err();
        assert!(refused.contains("The approval prompt failed"), "{refused}");
        assert_eq!(audit(&mut events), ("denied".into(), false));
    }

    #[tokio::test]
    async fn nothing_that_matches_runs_once_the_turn_is_stopped() {
        /// Approves for the session, just after the turn was stopped.
        struct Late(CancellationToken);
        #[async_trait]
        impl Approver for Late {
            async fn ask(&self, _: &Value) -> Result<Decision, String> {
                self.0.cancel();
                tokio::task::yield_now().await;
                Ok(Decision::ApproveSession)
            }
        }
        let (mut guard, _, mut events) = guard(Some(Ok(Decision::Deny)));
        guard.approver = Some(Arc::new(Late(guard.stop.clone())));
        assert!(guard.check(DANGEROUS).await.is_err());
        assert_eq!(audit(&mut events), ("denied".into(), false));
        assert!(guard.approvals.lock().is_empty(), "it counts for no later turn");

        // Nor what was approved before.
        guard.approvals.add("chat", &match_command(DANGEROUS).unwrap().rule_id);
        assert!(guard.check(DANGEROUS).await.is_err());
        assert_eq!(guard.check("ls -la").await, Ok(()));
        guard.stop = CancellationToken::new();
        assert_eq!(guard.check(DANGEROUS).await, Ok(()));
    }

    #[tokio::test]
    async fn a_wrapped_command_is_screened_layer_by_layer() {
        let (guard, answers, mut events) = guard(Some(Ok(Decision::Deny)));
        // A layer's own words: the script of the inner wrapper ends at `;`.
        let wrapped = r#"/bin/bash -lc "bash -c 'ls'; rm -rf ~""#;
        assert!(guard.check_wrapped(wrapped).await.is_err());
        assert_eq!(audit(&mut events), ("denied".into(), false));
        let asked = answers.unwrap().1.lock().unwrap().clone();
        // The card shows the whole command, and the layer that matched.
        assert_eq!(asked[0]["command"], wrapped);
        assert!(asked[0]["matchedSegment"].as_str().unwrap().contains("rm -rf ~"));
        assert_eq!(guard.check_wrapped("/bin/bash -lc 'ls -la'").await, Ok(()));
    }

    #[test]
    fn the_oldest_chats_approvals_go_first() {
        let approvals = Approvals::default();
        for chat in 0..=MAX_CHATS {
            approvals.add(&chat.to_string(), "rule");
        }
        assert!(!approvals.has("0", "rule") && approvals.has("1", "rule"));
    }
}
