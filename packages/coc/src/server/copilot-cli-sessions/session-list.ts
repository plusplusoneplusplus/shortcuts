/**
 * Read-only list of Copilot CLI sessions on this machine, from
 * `~/.copilot/session-state/<id>/` (`workspace.yaml` + `events.jsonl`).
 *
 * Only sessions the Copilot CLI itself started (`client_name` `github/cli` or
 * `github/autopilot`) with at least one user message are listed. The folder
 * also holds CoC's own Copilot SDK sessions (`client_name: sdk`) and, on a
 * long-used machine, thousands of older VS Code sessions with no client name;
 * those are classified once from `workspace.yaml` and skipped without another
 * stat. Listable sessions are re-read only when `events.jsonl` or
 * `workspace.yaml` changes, so listing is cheap enough for every chat-list
 * load. Nothing in `~/.copilot` is written.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import yaml from 'js-yaml';

/** One listed Copilot CLI session. */
export interface CopilotCliSessionInfo {
    id: string;
    /** The CLI's summary, else the first user message (one line). */
    title: string;
    /** Folder the session started in (its git root when known). */
    folder: string;
    /** `folder` with symlinks resolved (macOS `/tmp` is `/private/tmp`), for repo matching. */
    realFolder: string;
    branch?: string;
    createdAt?: Date;
    updatedAt: Date;
}

/** Client names the Copilot CLI writes for sessions it starts itself. */
export const COPILOT_CLI_CLIENT_NAMES: ReadonlySet<string> = new Set(['github/cli', 'github/autopilot']);

/** Longest title kept, in characters. */
const TITLE_MAX = 120;
/** Bytes of `events.jsonl` read while looking for the first user message. */
const FIRST_MESSAGE_SCAN_BYTES = 4 * 1024 * 1024;

/** `~/.copilot/session-state`, honouring `COPILOT_HOME` like the CLI does. */
export function defaultCopilotSessionStateDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
    const copilotHome = env.COPILOT_HOME ? path.resolve(home, env.COPILOT_HOME) : path.join(home, '.copilot');
    return path.join(copilotHome, 'session-state');
}

/** A session id is one safe path segment. */
export function isSafeSessionId(id: string): boolean {
    return id.length > 0 && !/[/\\\0]/.test(id) && id !== '.' && id !== '..';
}

function oneLine(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
}

function toDate(value: unknown): Date | undefined {
    if (value instanceof Date) {return Number.isNaN(value.getTime()) ? undefined : value;}
    if (typeof value !== 'string' || !value) {return undefined;}
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The first `user.message` content in an `events.jsonl`, or undefined. */
async function readFirstUserMessage(eventsPath: string): Promise<string | undefined> {
    const stream = fs.createReadStream(eventsPath, { encoding: 'utf8', end: FIRST_MESSAGE_SCAN_BYTES - 1 });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            if (!line.includes('"user.message"')) {continue;}
            try {
                const event = JSON.parse(line);
                if (event?.type === 'user.message' && typeof event.data?.content === 'string') {
                    return event.data.content;
                }
            } catch { /* a partially written line */ }
        }
        return undefined;
    } finally {
        lines.close();
        stream.destroy();
    }
}

interface CacheEntry {
    /** `never`: not a CLI session, never re-read. Otherwise the file stamps the entry was read at. */
    stamp: string;
    /** Undefined when the session is not listable. */
    info?: CopilotCliSessionInfo;
}

const NEVER = 'never';

async function readWorkspaceYaml(dir: string): Promise<Record<string, unknown> | undefined> {
    try {
        const parsed = yaml.load(await fs.promises.readFile(path.join(dir, 'workspace.yaml'), 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        return undefined;
    }
}

/** Reads one CLI session's metadata; undefined when it has no user message yet. */
async function readSession(dir: string, id: string, meta: Record<string, unknown>, eventsMtime: Date): Promise<CopilotCliSessionInfo | undefined> {
    const firstMessage = await readFirstUserMessage(path.join(dir, 'events.jsonl')).catch(() => undefined);
    if (!firstMessage?.trim()) {return undefined;}
    const folder = str(meta.git_root) ?? str(meta.cwd) ?? '';
    const realFolder = folder ? await fs.promises.realpath(folder).catch(() => folder) : '';
    return {
        id,
        title: oneLine(str(meta.summary) ?? str(meta.name) ?? firstMessage),
        folder,
        realFolder,
        ...(str(meta.branch) ? { branch: str(meta.branch) } : {}),
        ...(toDate(meta.created_at) ? { createdAt: toDate(meta.created_at) } : {}),
        updatedAt: eventsMtime,
    };
}

/** Listing over one `session-state` folder with a per-session metadata cache. */
export class CopilotCliSessionIndex {
    private readonly cache = new Map<string, CacheEntry>();

    constructor(readonly sessionStateDir: string = defaultCopilotSessionStateDir()) {}

    /** Every listable session, newest activity first. Missing folder = none. */
    async list(): Promise<CopilotCliSessionInfo[]> {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(this.sessionStateDir, { withFileTypes: true });
        } catch {
            return [];
        }
        const seen = new Set<string>();
        const infos = await Promise.all(entries.filter(e => e.isDirectory() && isSafeSessionId(e.name)).map(async entry => {
            const id = entry.name;
            seen.add(id);
            const cached = this.cache.get(id);
            if (cached?.stamp === NEVER) {return undefined;}
            const dir = path.join(this.sessionStateDir, id);
            const [events, workspace] = await Promise.all([
                fs.promises.stat(path.join(dir, 'events.jsonl')).catch(() => undefined),
                fs.promises.stat(path.join(dir, 'workspace.yaml')).catch(() => undefined),
            ]);
            const stamp = `${events?.mtimeMs ?? 0}:${events?.size ?? 0}:${workspace?.mtimeMs ?? 0}`;
            if (cached?.stamp === stamp) {return cached.info;}
            // No workspace.yaml yet (a session being created): look again next time.
            const meta = workspace?.isFile() ? await readWorkspaceYaml(dir) : undefined;
            if (!meta) {
                this.cache.delete(id);
                return undefined;
            }
            // The creating client never changes, so anything else is skipped for good.
            const clientName = str(meta.client_name);
            if (!clientName || !COPILOT_CLI_CLIENT_NAMES.has(clientName)) {
                this.cache.set(id, { stamp: NEVER });
                return undefined;
            }
            const info = events?.isFile() ? await readSession(dir, id, meta, events.mtime) : undefined;
            this.cache.set(id, { stamp, info });
            return info;
        }));
        for (const id of this.cache.keys()) {
            if (!seen.has(id)) {this.cache.delete(id);}
        }
        return infos
            .filter((info): info is CopilotCliSessionInfo => !!info)
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    }
}

function normalizeFolder(folder: string): string {
    let out = path.resolve(folder).replace(/\\/g, '/').replace(/\/+$/, '');
    if (process.platform === 'win32' || process.platform === 'darwin') {out = out.toLowerCase();}
    return out;
}

/** Whether `folder` is `root` or inside it (separators, trailing slash and case-insensitive file systems normalized). */
export function isFolderWithin(folder: string, root: string): boolean {
    if (!folder || !root) {return false;}
    const f = normalizeFolder(folder);
    const r = normalizeFolder(root);
    return f === r || f.startsWith(`${r}/`);
}
