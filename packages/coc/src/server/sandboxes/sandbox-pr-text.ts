/**
 * PR title and description for a sandbox repo, written by AI from what the
 * branch actually changed (commits, files, diff) and what the chat was asked
 * to do. One stateless lookup through {@link invokeOneShotAI}, like the Git
 * tab's commit message. When the lookup fails, the title falls back to the
 * branch's commit subjects, then to the sandbox title.
 */

import type { SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { invokeOneShotAI, type OneShotAIResult } from '../core/one-shot-ai';

/** Max diff characters sent to the model; commits and the file list are always sent. */
export const PR_TEXT_DIFF_MAX_CHARS = 60_000;
/** Max characters of the chat's first request sent to the model. */
export const PR_TEXT_REQUEST_MAX_CHARS = 2_000;
/** Max commits listed in the prompt. */
export const PR_TEXT_COMMITS_MAX = 50;
/** Longest title kept. */
export const PR_TITLE_MAX_CHARS = 100;

export interface SandboxPrText {
    title: string;
    body?: string;
}

export interface SandboxPrContext {
    repoName: string;
    /** Newest first, as `git log` prints them. */
    commits: Array<{ subject: string; body: string }>;
    /** `git diff --name-status` lines. */
    files: string[];
    diff: string;
    /** What the chat was first asked to do, if known. */
    request?: string;
}

export type SandboxPrTextInvoke = (prompt: string) => Promise<OneShotAIResult>;

type Git = (args: string[], cwd: string) => Promise<string>;

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

/** Read the branch's commits, changed files and diff against its base commit. */
export async function readSandboxPrContext(git: Git, repo: SandboxRepo, request?: string): Promise<SandboxPrContext> {
    const range = `${repo.baseSha}..HEAD`;
    const log = await git(['log', `--max-count=${PR_TEXT_COMMITS_MAX}`, `--format=%s${FIELD_SEP}%b${RECORD_SEP}`, range], repo.path);
    const commits = log.split(RECORD_SEP)
        .map(entry => entry.replace(/^\n+/, ''))
        .filter(entry => entry.trim())
        .map(entry => {
            const [subject, body = ''] = entry.split(FIELD_SEP);
            return { subject: subject.trim(), body: body.trim() };
        });
    const files = (await git(['diff', '--name-status', `${repo.baseSha}`, 'HEAD'], repo.path)).split('\n').filter(Boolean);
    const diff = await git(['diff', `${repo.baseSha}`, 'HEAD'], repo.path);
    return { repoName: repo.name, commits, files, diff, ...(request?.trim() ? { request: request.trim() } : {}) };
}

/** The generation prompt. */
export function buildSandboxPrTextPrompt(context: SandboxPrContext): string {
    let diff = context.diff;
    let truncated = '';
    if (diff.length > PR_TEXT_DIFF_MAX_CHARS) {
        diff = diff.slice(0, PR_TEXT_DIFF_MAX_CHARS);
        truncated = `\n[diff truncated: the first ${PR_TEXT_DIFF_MAX_CHARS} of ${context.diff.length} characters; use the commits and file list for the rest]`;
    }
    const request = context.request && context.request.length > PR_TEXT_REQUEST_MAX_CHARS
        ? `${context.request.slice(0, PR_TEXT_REQUEST_MAX_CHARS)}…`
        : context.request;
    return [
        `You write the title and description of a pull request for the repository "${context.repoName}".`,
        '',
        'Rules:',
        '- First line: the title. Imperative mood, at most 72 characters, says what the change does for a reader of the PR list. No prefix like "PR:", no trailing period, no quotes.',
        '- Then one blank line, then the description in Markdown: one or two sentences on what changed and why, then a few bullets with the notable changes. Keep it short; do not list every file.',
        '- Describe only what the diff and commits show. Do not mention the chat, the AI, or this prompt.',
        '- Output ONLY the title line and the description. No code fences around the whole answer, no preamble.',
        '',
        ...(request ? ['What the work was asked to do (context only; the diff is the source of truth):', '<request>', request, '</request>', ''] : []),
        'Commits on the branch (newest first):',
        ...(context.commits.length ? context.commits.map(c => `- ${c.subject}${c.body ? `\n  ${c.body.split('\n').join('\n  ')}` : ''}`) : ['- (none)']),
        '',
        `Changed files (${context.files.length}):`,
        ...context.files.slice(0, 200).map(f => `- ${f.replace(/\t/g, ' ')}`),
        ...(context.files.length > 200 ? [`- … and ${context.files.length - 200} more`] : []),
        '',
        'Diff:',
        '<diff>',
        diff.replace(/\s+$/, '') + truncated,
        '</diff>',
    ].join('\n');
}

/** The model's answer as a title and description, or null when it has no usable title. */
export function parseSandboxPrText(raw: string): SandboxPrText | null {
    let text = (raw ?? '').replace(/\r\n/g, '\n').trim();
    const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
    if (fenced) {text = fenced[1].trim();}
    const lines = text.split('\n');
    const title = cleanTitle(lines.shift() ?? '');
    if (!title) {return null;}
    const body = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return body ? { title, body } : { title };
}

/** Title when the AI gives none: the newest commit's subject, else the sandbox title. */
export function fallbackSandboxPrTitle(context: Pick<SandboxPrContext, 'commits'>, sandboxTitle: string): string {
    return cleanTitle(context.commits[0]?.subject ?? '') || sandboxTitle;
}

/**
 * AI title and description for one repo's PR; never throws. On any failure
 * the title falls back to {@link fallbackSandboxPrTitle} and there is no body.
 */
export async function writeSandboxPrText(
    git: Git,
    repo: SandboxRepo,
    options: { sandboxTitle: string; request?: string; invoke?: SandboxPrTextInvoke },
): Promise<SandboxPrText> {
    let context: SandboxPrContext | undefined;
    try {
        context = await readSandboxPrContext(git, repo, options.request);
        const invoke = options.invoke ?? (prompt => invokeOneShotAI(prompt, { workingDirectory: repo.path }));
        const result = await invoke(buildSandboxPrTextPrompt(context));
        const parsed = result.success ? parseSandboxPrText(result.response) : null;
        if (parsed) {return parsed;}
    } catch {
        // fall through to the fallback title
    }
    return { title: context ? fallbackSandboxPrTitle(context, options.sandboxTitle) : options.sandboxTitle };
}

function cleanTitle(line: string): string {
    const title = line.trim()
        .replace(/^#+\s*/, '')
        .replace(/^(title|pr title)\s*:\s*/i, '')
        .replace(/^["'`*]+|["'`*]+$/g, '')
        .replace(/\.$/, '')
        .trim();
    return title.length > PR_TITLE_MAX_CHARS ? `${title.slice(0, PR_TITLE_MAX_CHARS - 1).trimEnd()}…` : title;
}
