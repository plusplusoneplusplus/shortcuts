/**
 * Built-in prompt texts, listed read-only in Admin > System Prompts
 * (ExtensionService, EXTENSION_KIND_PROMPT). No route or HTTP concerns live here.
 */

import { READ_ONLY_SYSTEM_MESSAGE } from '@plusplusoneplusplus/coc-agent-sdk';
import { SUGGEST_FOLLOW_UPS_DESCRIPTION } from '../llm-tools/suggest-follow-ups-tool';

export interface BuiltInPrompt {
    id: string;
    title: string;
    group: string;
    source: string;
    description: string;
    /** Built-in default text. */
    text: string;
}

export function getBuiltInPrompts(): Record<string, BuiltInPrompt> {
    return {
        'read-only-mode': {
            id: 'read-only-mode',
            title: 'Read-only Mode',
            group: 'Pipeline',
            source: 'coc-agent-sdk/src/types.ts',
            description: 'Directive prepended to Ask-mode user turns blocking file edits',
            text: READ_ONLY_SYSTEM_MESSAGE,
        },
        'task-creation': {
            id: 'task-creation',
            title: 'Task Creation',
            group: 'Pipeline',
            source: 'forge/tasks/task-prompt-builder.ts',
            description: 'Instructions for creating .plan.md files — naming, structure',
            text: `Can you draft a plan given user's ask: \${description}

**IMPORTANT: Output Location Requirement**
1. You MUST save the file to this EXACT directory: \${targetPath}
- Create a single .plan.md file
- Do NOT save to any other location
- Do NOT use your session state or any other directory
2. You MUST NOT implement the task, you are only responsible for creating the plan file.`,
        },
        'plan-generation': {
            id: 'plan-generation',
            title: 'Plan Generation',
            group: 'Pipeline',
            source: 'forge/tasks/task-prompt-builder.ts',
            description: 'System message governing plan document structure and output location',
            text: `You are a plan generator. Your sole responsibility is to produce a .plan.md file(s).

## Output Rules
\${locationBlock}
- File names MUST be kebab-case and end with \`.plan.md\` (e.g. \`oauth2-authentication.plan.md\`).
- You MUST NOT implement the plan. Only create the plan document.
- Do NOT save files to your session state or any directory other than the specified target.

## Plan Document Structure
The plan file should include:
- A clear title (H1)
- Problem statement and proposed approach
- Acceptance criteria
- Subtasks broken into actionable items
- Notes or open questions (if any)`,
        },
        'skill-prompt-wrapper': {
            id: 'skill-prompt-wrapper',
            title: 'Skill Prompt Wrapper',
            group: 'Pipeline',
            source: 'forge/pipeline/phases/prompt-resolution.ts',
            description: 'Section headers [Skill Guidance] / [Task] wrapping skill + main prompt',
            text: `[Skill Guidance: \${skillName}]
\${skillContent}

[Task]
\${mainPrompt}`,
        },
        'follow-up-suggestions': {
            id: 'follow-up-suggestions',
            title: 'Follow-up Suggestions',
            group: 'UI',
            source: 'coc/server/suggest-follow-ups-tool.ts',
            description: 'Tool description controlling when/how AI calls suggest_follow_ups',
            text: SUGGEST_FOLLOW_UPS_DESCRIPTION,
        },
    };
}

