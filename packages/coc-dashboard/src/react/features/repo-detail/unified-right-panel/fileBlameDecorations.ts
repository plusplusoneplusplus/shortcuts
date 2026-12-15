/**
 * fileBlameDecorations — paints a file's `HEAD` blame into a Monaco editor
 * (`features.fileBlame`).
 *
 * Every buffer line gets a fixed-width label injected before its text, so the
 * code stays aligned: the first line of a run names its commit (author and
 * date) or "Not committed yet", the rest of the run is blank. Hovering a line
 * shows the full subject, author and date. Clicking an attributed label hands
 * its commit hash to the host. The mapping is recomputed on every buffer edit,
 * so changed lines turn "Not committed yet" instead of keeping a stale commit.
 * The hover's short hash links to the same commit.
 */

import type { editor as monacoEditor, IMarkdownString } from 'monaco-editor';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { BlameResponse, Commit } from '@plusplusoneplusplus/coc-api';

/** The blame fields these decorations read. */
export type FileBlameData = Pick<BlameResponse, 'lines' | 'commits'>;
type BlameCommit = Pick<Commit, 'sha' | 'shortSha' | 'subject' | 'author' | 'committedAt'>;
import type { EditorModelMountContext } from '../../../shared/file-viewer/MonacoFileEditor';
import { NOT_COMMITTED_LABEL, blameRuns, mapBlameToBuffer, splitBufferLines } from './fileBlameModel';

/** CSS class on the injected gutter label (styled in tailwind.css). */
export const FILE_BLAME_LABEL_CLASS = 'file-blame-label';
/** Extra class on labels of lines that are not committed yet. */
export const FILE_BLAME_UNCOMMITTED_CLASS = 'file-blame-uncommitted';
/** Prefix of the per-attachment Monaco command the hover's hash link runs. */
export const FILE_BLAME_OPEN_COMMIT_COMMAND = 'coc.fileBlame.openCommit';

let nextAttachmentId = 0;

const AUTHOR_WIDTH = 12;
/** Characters every injected label occupies, separator included. */
export const FILE_BLAME_LABEL_WIDTH = AUTHOR_WIDTH + 1 + 10 + 2;

function fit(text: string, width: number): string {
    return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

function formatDay(date: Timestamp | undefined): string {
    return date ? timestampDate(date).toISOString().slice(0, 10) : '';
}

const commitsBySha = (blame: FileBlameData) => new Map(blame.commits.map(c => [c.sha, c as BlameCommit]));

/** The compact label shown on the first line of a run. */
export function formatBlameLabel(commit: BlameCommit | null): string {
    const text = commit ? `${fit(commit.author, AUTHOR_WIDTH)} ${formatDay(commit.committedAt)}` : NOT_COMMITTED_LABEL;
    return fit(text, FILE_BLAME_LABEL_WIDTH - 2).padEnd(FILE_BLAME_LABEL_WIDTH);
}

function escapeMarkdown(text: string): string {
    return text.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, '\\$&');
}

/**
 * The hover shown for every line of a run. With `openCommand`, the short hash
 * links to that Monaco command (the only command the hover trusts).
 */
export function formatBlameHover(commit: BlameCommit | null, openCommand?: string): IMarkdownString {
    if (!commit) return { value: escapeMarkdown(NOT_COMMITTED_LABEL) };
    const when = commit.committedAt ? timestampDate(commit.committedAt).toLocaleString() : '';
    const hash = `\`${commit.shortSha}\``;
    return {
        value: [
            `**${escapeMarkdown(commit.subject)}**`,
            `${escapeMarkdown(commit.author)} · ${escapeMarkdown(when)}`,
            openCommand ? `[${hash}](command:${openCommand}?${encodeURIComponent(JSON.stringify([commit.sha]))} "Open commit")` : hash,
        ].join('\n\n'),
        ...(openCommand ? { isTrusted: { enabledCommands: [openCommand] } } : {}),
    };
}

/** Builds one decoration per buffer line for the given blame and buffer text. */
export function buildBlameDecorations(
    blame: FileBlameData,
    text: string,
    cursorStopsNone: monacoEditor.InjectedTextCursorStops,
    openCommand?: string,
): monacoEditor.IModelDeltaDecoration[] {
    const blank = ' '.repeat(FILE_BLAME_LABEL_WIDTH);
    const decorations: monacoEditor.IModelDeltaDecoration[] = [];
    const commits = commitsBySha(blame);
    for (const run of blameRuns(mapBlameToBuffer(blame.lines, splitBufferLines(text)))) {
        const commit = run.hash ? commits.get(run.hash) ?? null : null;
        const hoverMessage = formatBlameHover(commit, openCommand);
        const inlineClassName = commit ? FILE_BLAME_LABEL_CLASS : `${FILE_BLAME_LABEL_CLASS} ${FILE_BLAME_UNCOMMITTED_CLASS}`;
        for (let line = run.startLine; line <= run.endLine; line++) {
            decorations.push({
                range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
                options: {
                    // Monaco drops injected text on an empty range without this.
                    showIfCollapsed: true,
                    hoverMessage,
                    before: {
                        content: line === run.startLine ? formatBlameLabel(commit) : blank,
                        inlineClassName,
                        cursorStops: cursorStopsNone,
                        ...(commit ? { attachedData: commit.sha } : {}),
                    },
                },
            });
        }
    }
    return decorations;
}

/**
 * Attaches blame decorations to a mounted editor and returns their cleanup.
 * `onOpenCommit` receives the hash of a clicked attributed label or hover link.
 */
export function attachFileBlameDecorations(
    { editor, monaco, model }: Pick<EditorModelMountContext, 'editor' | 'monaco' | 'model'>,
    blame: FileBlameData,
    onOpenCommit: (hash: string) => void,
): () => void {
    const cursorStopsNone = monaco.editor.InjectedTextCursorStops.None;
    const known = commitsBySha(blame);
    // Monaco commands are global, so each attachment links to its own command.
    const openCommand = `${FILE_BLAME_OPEN_COMMIT_COMMAND}.${++nextAttachmentId}`;
    const command = monaco.editor.registerCommand(openCommand, (_accessor: unknown, hash: unknown) => {
        if (typeof hash === 'string' && known.has(hash)) onOpenCommit(hash);
    });
    const build = () => buildBlameDecorations(blame, model.getValue(), cursorStopsNone, openCommand);
    const collection = editor.createDecorationsCollection(build());
    const change = model.onDidChangeContent(() => collection.set(build()));
    const click = editor.onMouseDown(event => {
        if (event.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return;
        // Monaco exposes injected text at runtime but omits it from its public mouse-target types.
        if (!('detail' in event.target)) return;
        const detail = event.target.detail as { injectedText?: { options: monacoEditor.InjectedTextOptions } };
        const hash = detail?.injectedText?.options.attachedData;
        if (typeof hash === 'string' && known.has(hash)) onOpenCommit(hash);
    });
    return () => {
        click.dispose();
        command.dispose();
        change.dispose();
        collection.clear();
    };
}
