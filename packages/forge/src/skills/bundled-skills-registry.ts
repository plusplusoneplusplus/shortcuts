import type { BundledSkill } from './types';

/**
 * Each skill must have a corresponding directory in resources/bundled-skills/.
 * Version is read from each skill's SKILL.md frontmatter at runtime.
 */
export const BUNDLED_SKILLS_REGISTRY: readonly BundledSkill[] = [
    {
        name: 'pipeline-generator',
        description: 'Generate optimized YAML pipeline or DAG workflow configurations from natural language requirements',
        relativePath: 'pipeline-generator',
    },
    {
        name: 'skill-for-skills',
        description: 'Create and update Agent Skills following the agentskills.io specification',
        relativePath: 'skill-for-skills',
    },
    {
        name: 'go-deep',
        description: 'Advanced research and verification methodologies using multi-phase approaches and parallel sub-agents',
        relativePath: 'go-deep',
    },
    {
        name: 'delegate',
        description: 'Delegate a job to a relevant existing chat or a new conversation. Use when the user asks to delegate or hand off work.',
        relativePath: 'delegate',
    },
    {
        name: 'rethink',
        description: 'Review a bug fix proposal and evaluate whether it is the cleanest solution, considering root cause alignment, simplicity, consistency, technical debt, side effects, and idiomatic alternatives',
        relativePath: 'rethink',
    },
    {
        name: 'code-refactoring',
        description: 'Automated code refactoring suggestion that drafts a refactoring plan for critical, high-value technical debt issues',
        relativePath: 'code-refactoring',
    },
    {
        name: 'kb-refresh',
        description: 'Distill recent CoC chat histories into knowledge-base skill improvements, proposing additions, updates, and removals',
        relativePath: 'kb-refresh',
    },
    {
        name: 'fresh-written',
        description: 'Rewrite documents, plans, and notes as if authored fresh each iteration — produce only the final intended state, never patch deltas on top of the previous version',
        relativePath: 'fresh-written',
    },
    {
        name: 'terse-replies',
        description: 'Ultra-compressed reply mode that cuts token usage ~50% while keeping full technical accuracy. Triggers on "be brief", "be terse", "less tokens", "/terse", or explicit token-efficiency requests',
        relativePath: 'terse-replies',
    },
    {
        name: 'cron',
        description: 'Schedule recurring follow-up messages into the current conversation. Supports fixed-interval monitoring and one-shot wakeups for dynamic self-pacing',
        relativePath: 'cron',
    },
    {
        name: 'artifact',
        description: 'Create or update an artifact (document, code, diagram, SVG, HTML page or image) beside the chat. Use when the user selects /artifact or asks for a plan, report, notes, code file, diagram, web page or image they can review.',
        relativePath: 'artifact',
    },
    {
        name: 'canvas',
        description: 'Build an interactive canvas (dashboard, widget, live chart or tool) that runs code beside the chat. Use when the user selects /canvas or asks for something interactive.',
        relativePath: 'canvas',
    },
    {
        name: 'classify-diff',
        description: 'Classify every hunk in a pull request diff by change type (logic, mechanical, test, generated) so reviewers can focus on what matters',
        relativePath: 'classify-diff',
    },
    {
        name: 'grill-me',
        description: 'Interview the user about a plan or design and produce an autonomy-ready spec artifact with decision tags and definition-of-done for Ralph loops. Triggers on "grill me", design stress-tests, or Ralph promotion synthesis.',
        relativePath: 'grill-me',
    },
    {
        name: 'excalidraw-diagram',
        description: 'Generate, read, and iteratively modify Excalidraw diagrams with write_artifact and read_artifact, interactive canvas:// previews, templates, schema references, and optional Python helpers',
        relativePath: 'excalidraw-diagram',
    },
    {
        name: 'ultra-ralph',
        description: 'Core instruction sets for Ralph autonomous coding loop phases — grill (clarification), synthesis (goal extraction), execution (iteration), iteration (user prompt), and final-check (read-only validation)',
        relativePath: 'ultra-ralph',
    },
    {
        name: 'dream',
        description: 'System prompts for the CoC Dream analyzer and critic internal steps — proposes and validates high-confidence dream card candidates from completed workspace conversations',
        relativePath: 'dream',
    },
    {
        name: 'handoff',
        description: 'Compact the current conversation into a handoff document for another agent to pick up',
        relativePath: 'handoff',
    },
    {
        name: 'trace-callstack',
        description: 'Trace the call stack of a function or feature and render it as a nested tree where every node links to its definition and call site',
        relativePath: 'trace-callstack',
    },
    {
        name: 'propose-diff',
        description: 'Propose a minimal unified diff for review without changing files. Use when the user asks to propose a diff, preview a patch, or review changes before applying them.',
        relativePath: 'propose-diff',
    },
    {
        name: 'todo',
        description: 'Track a task as a To-do item and start it in a tracked conversation. Use when the user runs /todo <task> or asks to track and start a task.',
        relativePath: 'todo',
    },
    {
        name: 'why',
        description: 'Explain the rationale behind a design, decision, or change.',
        relativePath: 'why',
    },
    {
        name: 'what',
        description: 'Explain what a system, component, or change does.',
        relativePath: 'what',
    },
    {
        name: 'how',
        description: 'Explain how something works or can be implemented.',
        relativePath: 'how',
    },
];
