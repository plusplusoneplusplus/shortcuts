//! The scripts and actions a task has around a new chat's first turn
//! (`beforeScript`, `afterScript` and `postActions` of its payload), for turns
//! that run here. Coc's `executors/wrapped-task-executor.ts` does the same
//! around the turns Node runs: change both.
//!
//! The script before runs first; when it fails, the chat does too, without a
//! turn. The one after always runs, and the actions run after a turn however
//! it went. What those come to changes nothing about the chat. Each step is
//! told to who watches the chat (`hook-step` events), and is not stored.
//!
//! Unlike in Node, stopping the chat ends the script or skill that runs then,
//! with the actions after it. The script after a turn that was stopped still
//! runs, and so do the actions.

use std::time::{Duration, Instant};

use coc_native_core::forge_skills::{resolver::resolve_skill, strip_frontmatter};
use coc_native_core::ralph::json::Js;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::chat_skills::{for_chat, Place};
use crate::chat_turns::{Ask, Reply, Start};
use crate::one_shot::{OneShots, Question};
use crate::prompt_completion;
use crate::rpc::Upstream;
use crate::services::Answer;
use crate::shell_scripts::{Ran, ShellScripts};
use crate::turn_writes::LiveTurn;

/// As long as a turn may take.
const SKILL_LIMIT: Duration = Duration::from_secs(8 * 60 * 60);

/// What is run around one chat's turn.
pub(crate) struct ChatScripts<'a> {
    pub ask: &'a Ask,
    pub live: &'a LiveTurn,
    pub node: &'a Upstream,
    pub scripts: &'a ShellScripts,
    pub models: &'a OneShots,
    pub stop: &'a CancellationToken,
}

/// Whether something is run around this turn: only a new chat's first one.
pub(crate) fn any(ask: &Ask) -> bool {
    let text = |name: &str| ask.payload[name].as_str().is_some_and(|text| !text.is_empty());
    let actions = ask.payload["postActions"].as_array().is_some_and(|list| !list.is_empty());
    ask.start == Start::First && (text("beforeScript") || text("afterScript") || actions)
}

/// What a step is, in its `hook-step` events.
struct Step(Vec<(&'static str, Value)>);

impl Step {
    fn new(name: &str, script: &str) -> Self {
        Self(vec![("step", name.into()), ("script", script.into())])
    }

    fn action(index: usize, kind: &str, what: &str) -> Self {
        let mut step = Self::new(&format!("post-action-{index}"), what);
        step.0.extend([("index", index.into()), ("actionType", kind.into())]);
        if kind == "skill" {
            step.0.push(("skillName", what.into()));
        }
        step
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn output(ran: &Ran) -> String {
    coc_native_core::executors::js_trim(&format!("{}{}", ran.stdout, ran.stderr)).to_owned()
}

fn message(answer: Answer) -> String {
    match answer {
        Answer::Error(error) => error.message,
        _ => "coc-server cannot look for this skill.".to_owned(),
    }
}

impl ChatScripts<'_> {
    fn text(&self, key: &str) -> Option<&str> {
        self.ask.payload[key].as_str().filter(|text| !text.is_empty())
    }

    fn actions(&self) -> &[Value] {
        self.ask.payload["postActions"].as_array().map_or(&[], Vec::as_slice)
    }

    /// What stops a step that begins now: a stop that came before it is not
    /// about it.
    fn stop(&self) -> CancellationToken {
        if self.stop.is_cancelled() {
            CancellationToken::new()
        } else {
            self.stop.clone()
        }
    }

    fn publish(&self, step: &Step, status: &str, ended: Option<(Option<&str>, Duration)>) {
        let mut fields: Vec<(&str, Js)> = Vec::new();
        for (key, value) in &step.0 {
            fields.push((*key, Js::from_value(value)));
            if *key == "step" {
                fields.push(("status", Js::str(status)));
            }
        }
        if let Some((output, took)) = ended {
            fields.extend(output.map(|output| ("output", Js::str(output))));
            fields.push(("durationMs", Js::Num(took.as_millis() as f64)));
        }
        let event = vec![("type", Js::str("hook-step")), ("hookStep", Js::obj(fields))];
        self.live.publish(Js::obj(event));
    }

    /// Runs a script as a step. Its output, as an error when it failed.
    async fn script(&self, step: Step, script: &str, quiet: bool) -> Result<String, String> {
        self.publish(&step, "running", None);
        let begun = Instant::now();
        let ran = self.scripts.run(script, self.text("workingDirectory"), None, &self.stop()).await;
        let result = match ran {
            Ok(ran) if ran.code == Some(0) => Ok(output(&ran)),
            Ok(ran) => Err(output(&ran)),
            Err(error) => Err(error),
        };
        let (status, output) = match &result {
            Ok(output) => ("done", (!quiet).then_some(output.as_str())),
            Err(output) => ("failed", Some(output.as_str())),
        };
        self.publish(&step, status, Some((output, begun.elapsed())));
        result
    }

    /// The script before the turn. An error says why there is no turn.
    pub async fn before(&self) -> Result<(), String> {
        let Some(script) = self.text("beforeScript") else { return Ok(()) };
        match self.script(Step::new("before", script), script, true).await {
            Ok(_) => Ok(()),
            Err(output) => Err(format!("Before-script failed: {output}")),
        }
    }

    /// The script after the turn.
    pub async fn after(&self) {
        if let Some(script) = self.text("afterScript") {
            let _ = self.script(Step::new("after", script), script, false).await;
        }
    }

    /// The actions after the turn that answered `reply`, with `response` as
    /// the chat shows it.
    pub async fn actions_after(&self, reply: &Reply, response: &str) {
        let context = self.context(reply, response);
        for (index, action) in self.actions().iter().enumerate() {
            let stop = self.stop();
            let field = |key: &str| action[key].as_str().unwrap_or_default();
            match field("type") {
                "script" => {
                    let script = field("script");
                    let _ = self.script(Step::action(index, "script", script), script, false).await;
                }
                "skill" => {
                    let name = field("skillName");
                    let step = Step::action(index, "skill", name);
                    self.publish(&step, "running", None);
                    let begun = Instant::now();
                    let answer = tokio::select! {
                        answer = self.skill(name, field("prompt"), &context) => answer,
                        () = stop.cancelled() => Err("Stopped by user".to_owned()),
                    };
                    let (status, output) = match &answer {
                        Ok(output) => ("done", output),
                        Err(error) => {
                            eprintln!("[coc-server] the skill {name} after a chat failed: {error}");
                            ("failed", error)
                        }
                    };
                    self.publish(&step, status, Some((Some(output), begun.elapsed())));
                }
                _ => {}
            }
            if stop.is_cancelled() {
                return;
            }
        }
    }

    /// Asks the agent the server runs on to follow a skill.
    async fn skill(&self, name: &str, prompt: &str, context: &str) -> Result<String, String> {
        let content = self.skill_text(name).await?;
        let content = content.ok_or_else(|| format!("Skill \"{name}\" not found"))?;
        let skill = format!("<skill name=\"{name}\">\n{content}\n</skill>");
        let parts = [context, &skill, prompt];
        let parts: Vec<&str> = parts.into_iter().filter(|part| !part.is_empty()).collect();
        let question = Question {
            prompt: parts.join("\n\n"),
            model: self.text("model").map(str::to_owned),
            mode: Some("autopilot"),
            limit: SKILL_LIMIT,
            work: true,
            folder: self.text("workingDirectory").map(str::to_owned),
            ..Question::default()
        };
        let (provider, launch) = prompt_completion::agent(self.node).await?;
        Ok(self.models.ask(&provider, &launch, &question).await?.text)
    }

    /// What a skill says: the folder's own, else that of the first place
    /// skills come from that has it.
    async fn skill_text(&self, name: &str) -> Result<Option<String>, String> {
        let folder = self.text("workingDirectory").unwrap_or_default().to_owned();
        let place = Place { folder: folder.clone(), ..Place::default() };
        let own = {
            let name = name.to_owned();
            tokio::task::spawn_blocking(move || {
                let cwd = std::env::current_dir().unwrap_or_default();
                let found = resolve_skill(&cwd.to_string_lossy(), &name, &folder, None);
                found.ok().filter(|_| !folder.is_empty()).map(|skill| skill.content)
            })
        };
        if let Some(own) = own.await.map_err(|error| error.to_string())? {
            return Ok(Some(own));
        }
        let folders = for_chat(self.node, place).await.map_err(message)?.skill_directories;
        for folder in folders {
            let file = std::path::Path::new(&folder).join(name).join("SKILL.md");
            if let Ok(text) = tokio::fs::read(file).await {
                return Ok(Some(strip_frontmatter(&String::from_utf8_lossy(&text)).0));
            }
        }
        Ok(None)
    }

    /// The chat, as a skill is told of it.
    fn context(&self, reply: &Reply, response: &str) -> String {
        let status = if reply.error.is_some() { "failed" } else { "success" };
        let mode = self.text("mode").unwrap_or("undefined");
        let response = Some(response).filter(|text| reply.error.is_none() && !text.is_empty());
        let mut lines = vec![
            "<task-context>".to_owned(),
            format!("  <status>{status}</status>"),
            format!("  <original-prompt>{}</original-prompt>", escape(self.ask.text())),
            format!("  <mode>{mode}</mode>"),
        ];
        let more = [
            ("model", self.text("model").map(str::to_owned)),
            ("working-directory", self.text("workingDirectory").map(str::to_owned)),
            ("response", response.map(escape)),
            ("error", reply.error.as_deref().filter(|error| !error.is_empty()).map(escape)),
        ];
        for (tag, text) in more {
            lines.extend(text.map(|text| format!("  <{tag}>{text}</{tag}>")));
        }
        lines.push("</task-context>".to_owned());
        lines.join("\n")
    }
}
