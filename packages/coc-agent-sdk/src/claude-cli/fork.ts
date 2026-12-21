/**
 * Claude rewind and fork without the Agent SDK's transcript code.
 *
 * The Claude Code CLI forks a session itself: a run started with
 * `--resume <source> --fork-session --session-id <new>` (plus
 * `--resume-session-at <entry>` to cut the history) writes the kept history to
 * `<new>.jsonl` once that run's first turn starts. A fork is therefore
 * recorded as pending (a small JSON file under `~/.coc/claude/forks`) and the
 * new id is handed back at once. The next turn or `/compact` on that id runs
 * with the fork flags; the record is dropped once the CLI has written the new
 * transcript, so a turn that fails before then simply forks again next time.
 *
 * The transcripts themselves are only read, never written: their format
 * belongs to Claude Code.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A fork the CLI has not written yet. */
export interface PendingClaudeFork {
    sourceSessionId: string;
    /** Keep the source history up to and including this transcript entry; omitted: all of it. */
    resumeSessionAt?: string;
    createdAt: string;
}

/** How a run on a session id resumes it. */
export interface ClaudeResumeOptions {
    resume: string;
    forkSession?: true;
    resumeSessionAt?: string;
    sessionId?: string;
}

/** What a rewind will do: the fork to record and how many messages it drops. */
export interface ClaudeRewindPlan {
    fork: PendingClaudeFork;
    eventsRemoved: number;
}

export interface ClaudeForkStoreOptions {
    /** CoC's home folder; default `~/.coc`. */
    cocHome?: string;
    /** Claude Code's config folder; default `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
    claudeConfigDir?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TranscriptEntry {
    type?: unknown;
    uuid?: unknown;
    parentUuid?: unknown;
    isSidechain?: unknown;
}

const isMessage = (entry: TranscriptEntry | undefined): boolean =>
    entry?.type === 'user' || entry?.type === 'assistant';

export class ClaudeForkStore {
    private readonly forksDir: string;
    private readonly configDir: string;

    constructor(options: ClaudeForkStoreOptions = {}) {
        this.forksDir = path.join(options.cocHome ?? path.join(os.homedir(), '.coc'), 'claude', 'forks');
        this.configDir = options.claudeConfigDir
            ?? process.env['CLAUDE_CONFIG_DIR']
            ?? path.join(os.homedir(), '.claude');
    }

    /** The session's transcript in any project folder, or `undefined`. */
    async transcriptPath(sessionId: string): Promise<string | undefined> {
        if (!UUID.test(sessionId)) return undefined;
        const projects = path.join(this.configDir, 'projects');
        let dirs: string[];
        try {
            dirs = await fs.promises.readdir(projects);
        } catch {
            return undefined;
        }
        for (const dir of dirs) {
            const candidate = path.join(projects, dir, `${sessionId}.jsonl`);
            try {
                if ((await fs.promises.stat(candidate)).isFile()) return candidate;
            } catch {
                // not in this project
            }
        }
        return undefined;
    }

    /**
     * The fork still to be written for `sessionId`. A record whose transcript
     * now exists is done and is removed.
     */
    async pending(sessionId: string): Promise<PendingClaudeFork | undefined> {
        if (!UUID.test(sessionId)) return undefined;
        const file = this.recordPath(sessionId);
        let fork: PendingClaudeFork;
        try {
            fork = JSON.parse(await fs.promises.readFile(file, 'utf8')) as PendingClaudeFork;
        } catch {
            return undefined;
        }
        if (await this.transcriptPath(sessionId)) {
            await fs.promises.rm(file, { force: true });
            return undefined;
        }
        if (typeof fork?.sourceSessionId !== 'string' || !UUID.test(fork.sourceSessionId)) return undefined;
        return fork;
    }

    /** How a run on `sessionId` resumes it: plainly, or by writing its pending fork. */
    async resumeOptions(sessionId: string): Promise<ClaudeResumeOptions> {
        const fork = await this.pending(sessionId);
        if (!fork) return { resume: sessionId };
        return {
            resume: fork.sourceSessionId,
            forkSession: true,
            ...(fork.resumeSessionAt ? { resumeSessionAt: fork.resumeSessionAt } : {}),
            sessionId,
        };
    }

    /** Record a fork of `sessionId` (its whole history, or up to `resumeSessionAt`) and return the new id. */
    async fork(sessionId: string, resumeSessionAt?: string): Promise<string> {
        const source = await this.source(sessionId);
        return this.record({
            sourceSessionId: source.sessionId,
            ...(resumeSessionAt ?? source.resumeSessionAt ? { resumeSessionAt: resumeSessionAt ?? source.resumeSessionAt } : {}),
        });
    }

    /**
     * Plan a rewind that drops `eventId` (a user message) and everything after
     * it: a fork that keeps the history up to the message before it.
     */
    async planRewind(sessionId: string, eventId: string): Promise<ClaudeRewindPlan> {
        const source = await this.source(sessionId);
        const entries = await readTranscript(source.transcript);
        const byUuid = new Map<string, TranscriptEntry>();
        for (const entry of entries) {
            if (typeof entry.uuid === 'string' && !byUuid.has(entry.uuid)) byUuid.set(entry.uuid, entry);
        }
        const chain = currentChain(entries, byUuid, source.resumeSessionAt);
        const anchorIndex = chain.findIndex(entry => entry.uuid === eventId);
        if (anchorIndex < 0) {
            throw new Error(`Claude session '${sessionId}' has no transcript entry '${eventId}' to rewind to.`);
        }
        const before = chain.slice(0, anchorIndex).reverse().find(isMessage);
        if (!before || typeof before.uuid !== 'string') {
            throw new Error(
                `Cannot rewind Claude session '${sessionId}' to its first transcript entry — ` +
                'the fork would have no history to branch from.',
            );
        }
        return {
            fork: { sourceSessionId: source.sessionId, resumeSessionAt: before.uuid, createdAt: new Date().toISOString() },
            eventsRemoved: chain.slice(anchorIndex).filter(isMessage).length,
        };
    }

    /** Store `fork` under a new session id and return that id. */
    async record(fork: Omit<PendingClaudeFork, 'createdAt'> & { createdAt?: string }): Promise<string> {
        const id = randomUUID();
        await fs.promises.mkdir(this.forksDir, { recursive: true, mode: 0o700 });
        const record: PendingClaudeFork = { createdAt: new Date().toISOString(), ...fork };
        await fs.promises.writeFile(this.recordPath(id), JSON.stringify(record), { mode: 0o600 });
        return id;
    }

    private recordPath(sessionId: string): string {
        return path.join(this.forksDir, `${sessionId}.json`);
    }

    /**
     * The transcript that holds `sessionId`'s history: its own, or for a
     * pending fork its source's (cut at the fork point).
     */
    private async source(sessionId: string): Promise<{ sessionId: string; transcript: string; resumeSessionAt?: string }> {
        if (!UUID.test(sessionId)) throw new Error(`Invalid Claude session id '${sessionId}'.`);
        const fork = await this.pending(sessionId);
        const sourceId = fork?.sourceSessionId ?? sessionId;
        const transcript = await this.transcriptPath(sourceId);
        if (!transcript) throw new Error(`Claude session '${sessionId}' has no transcript on this machine.`);
        return { sessionId: sourceId, transcript, ...(fork?.resumeSessionAt ? { resumeSessionAt: fork.resumeSessionAt } : {}) };
    }
}

async function readTranscript(file: string): Promise<TranscriptEntry[]> {
    const entries: TranscriptEntry[] = [];
    for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        try {
            const entry = JSON.parse(line) as unknown;
            if (entry && typeof entry === 'object') entries.push(entry as TranscriptEntry);
        } catch {
            // a torn or foreign line; the CLI skips these too
        }
    }
    return entries;
}

/**
 * The main conversation in order: from `end` (or the last main-thread
 * message) back through `parentUuid` links to the start.
 */
function currentChain(entries: TranscriptEntry[], byUuid: Map<string, TranscriptEntry>, end?: string): TranscriptEntry[] {
    let leaf: TranscriptEntry | undefined;
    if (end) {
        leaf = byUuid.get(end);
    } else {
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (isMessage(entry) && entry?.isSidechain !== true && typeof entry?.uuid === 'string') {
                leaf = entry;
                break;
            }
        }
    }
    const chain: TranscriptEntry[] = [];
    const seen = new Set<string>();
    for (let entry = leaf; entry && typeof entry.uuid === 'string' && !seen.has(entry.uuid);) {
        seen.add(entry.uuid);
        chain.push(entry);
        entry = typeof entry.parentUuid === 'string' ? byUuid.get(entry.parentUuid) : undefined;
    }
    return chain.reverse();
}
