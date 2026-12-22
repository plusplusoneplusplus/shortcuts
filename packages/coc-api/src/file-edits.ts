import { create } from '@bufbuild/protobuf';
import { FileEditSchema, type FileEdit } from './gen/coc/v1/chat_pb';

/** Lines kept around a change as context. */
const CONTEXT = 3;
const PATHS = ['file_path', 'path', 'filePath', 'filename'];
const CONTENTS = ['content', 'file_text', 'contents'];
const PAIRS = [['old_string', 'new_string'], ['old_str', 'new_str'], ['oldString', 'newString']];

type Rec = Record<string, unknown>;
const record = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : undefined);
const firstString = (input: Rec, keys: readonly string[]) => keys.map(k => input[k]).find((v): v is string => typeof v === 'string');

/** A text's lines, without the empty one after a final newline. */
function linesOf(text: string): string[] {
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') {lines.pop();}
    return lines;
}

/** A hunk of a unified diff. The tool never says where in the file it is, so it starts at line 1. */
function hunkOf(lines: string[]): string {
    const added = lines.filter(l => l.startsWith('+')).length;
    const removed = lines.filter(l => l.startsWith('-')).length;
    const context = lines.filter(l => l.startsWith(' ')).length;
    const range = (count: number) => `${count ? 1 : 0},${count}`;
    return [`@@ -${range(removed + context)} +${range(added + context)} @@`, ...lines, ''].join('\n');
}

/** One replacement: the lines both sides share at the ends are context, the rest is removed, then added. */
function replacement(oldText: string, newText: string): string {
    const before = linesOf(oldText), after = linesOf(newText);
    const shorter = Math.min(before.length, after.length);
    let head = 0;
    while (head < shorter && before[head] === after[head]) {head++;}
    let tail = 0;
    while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {tail++;}
    const end = before.length - tail;
    if (head === end && head === after.length - tail) {return '';}
    return hunkOf([
        ...before.slice(Math.max(0, head - CONTEXT), head).map(l => ` ${l}`),
        ...before.slice(head, end).map(l => `-${l}`),
        ...after.slice(head, after.length - tail).map(l => `+${l}`),
        ...before.slice(end, end + CONTEXT).map(l => ` ${l}`),
    ]);
}

const note = (text: string) => `@@ -0,0 +0,0 @@\n\\ ${text}\n`;
const edit = (path: string, diff: string) => create(FileEditSchema, { path, diff });

/** The files of a git diff, each with its hunks as they are. */
function gitDiffEdits(text: string): FileEdit[] {
    return text.split(/^(?=diff --git )/m).filter(s => s.startsWith('diff --git ')).flatMap(section => {
        const lines = linesOf(section);
        const names = /^diff --git (?:a\/)?(.+?) (?:b\/(.+)|\/dev\/null)$/.exec(lines[0].trimEnd());
        const at = lines.findIndex(l => l.startsWith('@@'));
        const head = at < 0 ? lines : lines.slice(0, at);
        const named = (prefix: string) => head.find(l => l.startsWith(prefix))?.slice(prefix.length).trimEnd();
        const from = named('rename from ');
        const path = named('rename to ') ?? named('+++ b/') ?? named('--- a/') ?? names?.[2] ?? names?.[1];
        if (!path) {return [];}
        if (at >= 0) {return [edit(path, `${lines.slice(at).join('\n')}\n`)];}
        if (from) {return [edit(path, note(`Renamed from ${from}`))];}
        if (head.some(l => l.startsWith('Binary files '))) {return [edit(path, note('Binary file'))];}
        if (head.some(l => l.startsWith('deleted file '))) {return [edit(path, note('File deleted'))];}
        if (head.some(l => l.startsWith('new file '))) {return [edit(path, note('Empty file added'))];}
        return [];
    });
}

/** The files of an apply_patch patch (`*** Update File: …`), whose hunks carry no line numbers. */
function patchEdits(text: string): FileEdit[] {
    const files: { path: string; kind: string; from?: string; hunks: string[][] }[] = [];
    for (const line of linesOf(text)) {
        const start = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trimEnd());
        const file = files[files.length - 1];
        if (start) {files.push({ path: start[2].trim(), kind: start[1], hunks: [] });}
        else if (!file) {continue;}
        else if (line.startsWith('*** Move to: ')) {
            file.from = file.path;
            file.path = line.slice('*** Move to: '.length).trim();
        }
        else if (line.startsWith('***')) {continue;}
        else if (line.startsWith('@@')) {file.hunks.push([]);}
        else {
            if (!file.hunks.length) {file.hunks.push([]);}
            // Some models leave the space off an empty context line.
            file.hunks[file.hunks.length - 1].push(line || ' ');
        }
    }
    return files.flatMap(({ path, kind, from, hunks }) => {
        const diff = hunks.filter(lines => lines.some(l => /^[+-]/.test(l))).map(hunkOf).join('');
        if (diff) {return [edit(path, diff)];}
        if (from) {return [edit(path, note(`Renamed from ${from}`))];}
        return kind === 'Delete' ? [edit(path, note('File deleted'))] : kind === 'Add' ? [edit(path, note('Empty file added'))] : [];
    });
}

/** The edits of one file given as text to replace, or as the whole new file. */
function textEdits(input: Rec): FileEdit[] {
    const path = firstString(input, PATHS);
    if (!path) {return [];}
    const pair = (from: Rec) => PAIRS.map(([o, n]) => [from[o], from[n]])
        .find((p): p is [string, string] => typeof p[0] === 'string' && typeof p[1] === 'string');
    let pairs: ([string, string] | undefined)[];
    if (Array.isArray(input.edits)) {
        pairs = input.edits.map(e => pair(record(e) ?? {}));
    } else {
        const content = firstString(input, CONTENTS);
        pairs = [pair(input) ?? (content !== undefined ? ['', content] : undefined)];
    }
    // An edit written in a way we don't know: better the raw input than half of the changes.
    if (pairs.includes(undefined)) {return [];}
    const diff = (pairs as [string, string][]).map(([o, n]) => replacement(o, n)).join('');
    return diff ? [edit(path, diff)] : [];
}

/** The diffs cut to `maxBytes` UTF-8 bytes in all, at a line's end; a cut one says so. */
function capped(edits: FileEdit[], maxBytes: number): FileEdit[] {
    const encoder = new TextEncoder();
    let left = maxBytes;
    return edits.map(({ path, diff }) => {
        const size = encoder.encode(diff).length;
        if (size <= left) {
            left -= size;
            return edit(path, diff);
        }
        const kept: string[] = [];
        for (const line of linesOf(diff)) {
            left -= encoder.encode(line).length + 1;
            if (left < 0) {break;}
            kept.push(line);
        }
        left = 0;
        const rest = '\\ The rest is too long to show';
        return edit(path, `${(kept.length ? [...kept, rest] : ['@@ -0,0 +0,0 @@', rest]).join('\n')}\n`);
    });
}

/**
 * What a file-editing tool call changed, one unified diff per file: Claude's
 * Edit, MultiEdit and Write, Copilot's edit and create, and apply_patch of
 * Codex and Copilot. Empty for every other call and for an edit that changes nothing.
 */
export function fileEditsOf(inputJson: string, maxBytes: number): FileEdit[] {
    let input: unknown;
    try { input = JSON.parse(inputJson); } catch { return []; }
    const fields = record(input);
    for (const patch of typeof input === 'string' ? [input] : [fields?.diff, fields?.patch, fields?.input]) {
        if (typeof patch !== 'string') {continue;}
        const edits = /^diff --git /m.test(patch) ? gitDiffEdits(patch) : /^\*\*\* (Add|Update|Delete) File: /m.test(patch) ? patchEdits(patch) : [];
        if (edits.length) {return capped(edits, maxBytes);}
    }
    return fields ? capped(textEdits(fields), maxBytes) : [];
}
