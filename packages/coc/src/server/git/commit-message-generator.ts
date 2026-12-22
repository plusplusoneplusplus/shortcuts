/**
 * AI commit-message generation for the dashboard "Commit…" dialog.
 *
 * One stateless lookup per request through {@link invokeOneShotAI}: no session,
 * no follow-up, no tools. The prompt asks for a Conventional Commits message
 * written from the diff the commit will actually take (staged-only or all).
 */

import * as path from 'path';
import type { WorkingTreeCommitContext } from '@plusplusoneplusplus/coc-native';
import { invokeOneShotAI, type OneShotAIResult } from '../core/one-shot-ai';

/** Max diff characters sent to the model; the file list is always sent. */
export const COMMIT_DIFF_MAX_CHARS = 60_000;
/** Max file rows listed in the prompt. */
export const COMMIT_FILE_LIST_MAX = 200;

/** The style rules the model must follow (also asserted by tests). */
export const COMMIT_MESSAGE_STYLE_RULES = [
    'Write the message in the Conventional Commits format:',
    '- First line: `type(scope): subject` — type is one of feat, fix, refactor, perf, test, docs, build, ci, chore, style, revert; scope is optional and short (e.g. a package or area name).',
    '- The subject is imperative mood ("add", not "added"), lower case, no trailing period, and the whole first line is at most 72 characters.',
    '- Then one blank line, then a short body (1-4 lines or a few bullets) explaining what changed and why. Wrap body lines at 72 characters.',
    '- Output ONLY the commit message text. No code fences, no quotes, no preamble.',
];

export type CommitMessageInvoke = (prompt: string, model?: string) => Promise<OneShotAIResult>;

const defaultInvoke: CommitMessageInvoke = (prompt, model) => invokeOneShotAI(prompt, { model });

function relPath(repoRoot: string, filePath: string): string {
    const rel = path.isAbsolute(filePath) ? path.relative(repoRoot, filePath) : filePath;
    return rel.split(path.sep).join('/');
}

/** Build the generation prompt from the commit context. */
export function buildCommitMessagePrompt(repoRoot: string, context: WorkingTreeCommitContext): string {
    const listed = context.files.slice(0, COMMIT_FILE_LIST_MAX)
        .map(file => `- ${file.status} ${relPath(repoRoot, file.filePath)}${file.stage === 'untracked' ? ' (new, untracked)' : ''}`);
    if (context.files.length > COMMIT_FILE_LIST_MAX) {
        listed.push(`- … and ${context.files.length - COMMIT_FILE_LIST_MAX} more files`);
    }
    let diff = context.diff;
    let truncatedNote = '';
    if (diff.length > COMMIT_DIFF_MAX_CHARS) {
        diff = diff.slice(0, COMMIT_DIFF_MAX_CHARS);
        truncatedNote = `\n[diff truncated: showing the first ${COMMIT_DIFF_MAX_CHARS} of ${context.diff.length} characters; use the file list for the rest]`;
    }
    return [
        'You write git commit messages.',
        '',
        ...COMMIT_MESSAGE_STYLE_RULES,
        '',
        `The commit will include ${context.mode === 'staged' ? 'only the staged changes' : 'all working-tree changes (including untracked files)'} — ${context.files.length} file(s):`,
        ...listed,
        '',
        'Diff:',
        '<diff>',
        diff.replace(/\s+$/, '') + truncatedNote,
        '</diff>',
    ].join('\n');
}

/** Normalize the raw model output into a clean commit message. */
export function cleanCommitMessage(raw: string): string {
    let text = (raw ?? '').replace(/\r\n/g, '\n').trim();
    const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
    if (fenced) text = fenced[1].trim();
    // Collapse 3+ blank lines; keep exactly one blank line after the subject.
    const lines = text.split('\n').map(line => line.replace(/\s+$/, ''));
    const subject = (lines.shift() ?? '').trim();
    const body = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return body ? `${subject}\n\n${body}` : subject;
}

export type GenerateCommitMessageResult =
    | { success: true; message: string }
    | { success: false; error: string; unavailable: boolean };

export async function generateCommitMessage(
    repoRoot: string,
    context: WorkingTreeCommitContext,
    options: { model?: string; invoke?: CommitMessageInvoke } = {},
): Promise<GenerateCommitMessageResult> {
    const invoke = options.invoke ?? defaultInvoke;
    const result = await invoke(buildCommitMessagePrompt(repoRoot, context), options.model);
    if (!result.success) return { success: false, error: result.error, unavailable: result.unavailable };
    const message = cleanCommitMessage(result.response);
    if (!message) return { success: false, error: 'AI returned an empty commit message', unavailable: false };
    return { success: true, message };
}
