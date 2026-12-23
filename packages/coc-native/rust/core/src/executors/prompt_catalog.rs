//! The built-in prompt texts that Admin > System Prompts lists read-only
//! (ExtensionService's `EXTENSION_KIND_PROMPT`).

use std::borrow::Cow;

use serde::Serialize;

use super::chat_mode::READ_ONLY_SYSTEM_MESSAGE;
use crate::llm_tools::definitions::definition;
use crate::ralph::json::Js;

#[derive(Clone, Debug, Serialize)]
pub struct BuiltInPrompt {
    pub id: &'static str,
    pub title: &'static str,
    /// Where it is used, for grouping.
    pub group: &'static str,
    /// The source file that defines it, for display.
    pub source: &'static str,
    pub description: &'static str,
    pub text: Cow<'static, str>,
}

const TASK_CREATION: &str = r#"Can you draft a plan given user's ask: ${description}

**IMPORTANT: Output Location Requirement**
1. You MUST save the file to this EXACT directory: ${targetPath}
- Create a single .plan.md file
- Do NOT save to any other location
- Do NOT use your session state or any other directory
2. You MUST NOT implement the task, you are only responsible for creating the plan file."#;

const PLAN_GENERATION: &str = r#"You are a plan generator. Your sole responsibility is to produce a .plan.md file(s).

## Output Rules
${locationBlock}
- File names MUST be kebab-case and end with `.plan.md` (e.g. `oauth2-authentication.plan.md`).
- You MUST NOT implement the plan. Only create the plan document.
- Do NOT save files to your session state or any directory other than the specified target.

## Plan Document Structure
The plan file should include:
- A clear title (H1)
- Problem statement and proposed approach
- Acceptance criteria
- Subtasks broken into actionable items
- Notes or open questions (if any)"#;

const SKILL_WRAPPER: &str = r#"[Skill Guidance: ${skillName}]
${skillContent}

[Task]
${mainPrompt}"#;

pub fn built_in_prompts() -> [BuiltInPrompt; 5] {
    let follow_ups = definition("suggest_follow_ups", &Js::Undef)
        .and_then(|tool| tool.get("description").map(Js::js_string))
        .unwrap_or_default();
    [
        BuiltInPrompt {
            id: "read-only-mode",
            title: "Read-only Mode",
            group: "Pipeline",
            source: "coc/src/agents/types.ts",
            description: "Directive prepended to Ask-mode user turns blocking file edits",
            text: READ_ONLY_SYSTEM_MESSAGE.into(),
        },
        BuiltInPrompt {
            id: "task-creation",
            title: "Task Creation",
            group: "Pipeline",
            source: "forge/tasks/task-prompt-builder.ts",
            description: "Instructions for creating .plan.md files — naming, structure",
            text: TASK_CREATION.into(),
        },
        BuiltInPrompt {
            id: "plan-generation",
            title: "Plan Generation",
            group: "Pipeline",
            source: "forge/tasks/task-prompt-builder.ts",
            description: "System message governing plan document structure and output location",
            text: PLAN_GENERATION.into(),
        },
        BuiltInPrompt {
            id: "skill-prompt-wrapper",
            title: "Skill Prompt Wrapper",
            group: "Pipeline",
            source: "forge/pipeline/phases/prompt-resolution.ts",
            description: "Section headers [Skill Guidance] / [Task] wrapping skill + main prompt",
            text: SKILL_WRAPPER.into(),
        },
        BuiltInPrompt {
            id: "follow-up-suggestions",
            title: "Follow-up Suggestions",
            group: "UI",
            source: "coc/server/suggest-follow-ups-tool.ts",
            description: "Tool description controlling when/how AI calls suggest_follow_ups",
            text: follow_ups.into(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_prompt_has_its_own_id_and_a_text() {
        let prompts = built_in_prompts();
        let mut ids: Vec<_> = prompts.iter().map(|prompt| prompt.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), prompts.len());
        assert!(prompts.iter().all(|prompt| !prompt.text.trim().is_empty()));
    }
}
