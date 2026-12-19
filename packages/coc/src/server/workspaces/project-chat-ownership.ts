/**
 * Project chat ownership — every chat starts from its project.
 *
 * A chat in a repo that belongs to exactly one project (repo group) is owned by
 * that project: {@link reconcileProjectChats} reassigns it in place, so it
 * keeps its id, transcript, provider session and working directory (the repo
 * folder) and only its owning workspace changes. The original repo is kept in
 * `metadata.migratedFromWorkspaceId`, and the same pass moves a chat back
 * when that no longer holds: the project was deleted, the repo left it or
 * joined another project, or the project turned on `memberChatsInRepos`.
 *
 * Running, queued and bot-controlled chats are skipped; a later pass picks
 * them up. The chat's wake-ups, Chat Pad, side notes and its artifacts and
 * canvases move with it. Bindings (commits, notes, PRs, work items) are keyed
 * by the repo they live in and name the chat by id, so they need no change.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getRepoDataPath } from '../paths';
import { CHAT_PADS_DIR_NAME } from '../pad/pad-store';
import { CHAT_SIDENOTES_DIR_NAME, sidenoteFileName } from '../processes/chat-sidenotes/chat-sidenotes-manager';
import { ensureDocumentsTable, DOCUMENTS_TABLE, noteDocumentsWritten } from '../storage/document-collection';
import type { CanvasStore } from '../canvas/canvas-store';
import { isRepoGroupWorkspaceId, readRepoGroup, REPO_GROUP_ID_PREFIX } from './repo-group-workspace';

/** Metadata key naming the repo a chat was moved from. */
export const MIGRATED_FROM_KEY = 'migratedFromWorkspaceId';

const BUSY_STATUSES = ['running', 'queued', 'cancelling'];

/** Every id starting with `group-`: `.` is the character after `-`. */
const PROJECT_WORKSPACE_RANGE = [REPO_GROUP_ID_PREFIX, REPO_GROUP_ID_PREFIX.replace(/-$/, '.')] as const;

export interface ProjectChatOwnershipDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces' | 'getDatabase'>;
    /** Moves a chat's artifacts and canvases with it; absent leaves them in place. */
    canvasStore?: Pick<CanvasStore, 'moveProcessRecords'>;
    log?: (message: string) => void;
}

export interface ReconcileResult {
    /** Chats moved from a repo into its project. */
    moved: number;
    /** Chats moved back to the repo they came from. */
    restored: number;
}

/**
 * The project that owns each repo's chats: repos in exactly one project, and
 * only where that project keeps chats (no `memberChatsInRepos`).
 */
export async function projectChatOwners(dataDir: string, store: Pick<ProcessStore, 'getWorkspaces'>): Promise<Map<string, string>> {
    const workspaces = await store.getWorkspaces();
    const registered = new Set(workspaces.map(ws => ws.id));
    const projectsOf = new Map<string, string[]>();
    const keepsChats = new Set<string>();
    for (const ws of workspaces) {
        if (!isRepoGroupWorkspaceId(ws.id)) continue;
        const file = readRepoGroup(dataDir, ws.id);
        if (!file) continue;
        if (!file.memberChatsInRepos) keepsChats.add(ws.id);
        for (const member of new Set(file.members)) {
            if (!registered.has(member) || isRepoGroupWorkspaceId(member)) continue;
            projectsOf.set(member, [...(projectsOf.get(member) ?? []), ws.id]);
        }
    }
    const owners = new Map<string, string>();
    for (const [repo, projects] of projectsOf) {
        if (projects.length === 1 && keepsChats.has(projects[0])) owners.set(repo, projects[0]);
    }
    return owners;
}

interface ChatRow { id: string; workspace_id: string; origin: string | null }

/**
 * Bring chat ownership in line with the projects: move member repos' idle
 * chats into their project and move chats back whose reason went away.
 * Idempotent; safe to run at startup and after any project change.
 */
export async function reconcileProjectChats(deps: ProjectChatOwnershipDeps): Promise<ReconcileResult> {
    const owners = await projectChatOwners(deps.dataDir, deps.store);
    const registered = new Set((await deps.store.getWorkspaces()).map(ws => ws.id));
    const db = deps.store.getDatabase();
    ensureDocumentsTable(db);
    const idle = `status NOT IN (${BUSY_STATUSES.map(() => '?').join(', ')}) AND json_extract(metadata, '$.botControl') IS NULL`;

    const moves: Array<{ id: string; from: string; to: string; origin: string | null }> = [];
    // Moved chats only ever live in project (group-*) workspaces. The range
    // keeps this on the workspace index: a json_extract over every process
    // read the whole table (5 s on a 10 GB database) every 10 minutes.
    const migrated = db.prepare(
        `SELECT id, workspace_id, json_extract(metadata, '$.${MIGRATED_FROM_KEY}') AS origin FROM processes
         WHERE workspace_id >= ? AND workspace_id < ?
           AND json_extract(metadata, '$.${MIGRATED_FROM_KEY}') IS NOT NULL AND ${idle}`,
    ).all<ChatRow>(...PROJECT_WORKSPACE_RANGE, ...BUSY_STATUSES);
    for (const row of migrated) {
        const origin = row.origin!;
        if (owners.get(origin) === row.workspace_id || !registered.has(origin)) continue;
        moves.push({ id: row.id, from: row.workspace_id, to: origin, origin: null });
    }
    const select = db.prepare(`SELECT id FROM processes WHERE workspace_id = ? AND ${idle}`);
    for (const [repo, project] of owners) {
        for (const { id } of select.all<{ id: string }>(repo, ...BUSY_STATUSES)) {
            moves.push({ id, from: repo, to: project, origin: repo });
        }
    }
    if (moves.length === 0) return { moved: 0, restored: 0 };

    const moveChat = db.prepare(
        `UPDATE processes SET workspace_id = ?, metadata = CASE WHEN ? IS NULL
             THEN json_remove(json_set(COALESCE(metadata, '{}'), '$.workspaceId', ?), '$.${MIGRATED_FROM_KEY}')
             ELSE json_set(COALESCE(metadata, '{}'), '$.workspaceId', ?, '$.${MIGRATED_FROM_KEY}', ?) END
         WHERE id = ? AND workspace_id = ? AND ${idle}`,
    );
    const moveWakeups = db.prepare('UPDATE wakeups SET workspace_id = ? WHERE process_id = ? AND workspace_id = ?');
    const movePad = db.prepare(`UPDATE ${DOCUMENTS_TABLE} SET workspace_id = ? WHERE collection = ? AND workspace_id = ? AND id = ?`);
    const done = db.transaction(() => moves.filter(move => {
        const changed = moveChat.run(move.to, move.origin, move.to, move.to, move.origin, move.id, move.from, ...BUSY_STATUSES).changes > 0;
        if (!changed) return false;
        moveWakeups.run(move.to, move.id, move.from);
        noteDocumentsWritten();
        movePad.run(move.to, CHAT_PADS_DIR_NAME, move.from, move.id);
        return true;
    }))();

    for (const move of done) moveSideNotes(deps, move.id, move.from, move.to);
    moveCanvasRecords(deps, done);
    const restored = done.filter(move => move.origin === null).length;
    const result = { moved: done.length - restored, restored };
    deps.log?.(`[project-chats] moved ${result.moved} chat(s) into projects, ${result.restored} back to their repos`);
    return result;
}

/** A chat's side-notes file follows it; failures are logged, never thrown. */
function moveSideNotes(deps: ProjectChatOwnershipDeps, processId: string, from: string, to: string): void {
    try {
        const name = sidenoteFileName(processId);
        const source = path.join(getRepoDataPath(deps.dataDir, from, CHAT_SIDENOTES_DIR_NAME), name);
        if (!fs.existsSync(source)) return;
        const targetDir = getRepoDataPath(deps.dataDir, to, CHAT_SIDENOTES_DIR_NAME);
        fs.mkdirSync(targetDir, { recursive: true });
        fs.renameSync(source, path.join(targetDir, name));
    } catch (err) {
        deps.log?.(`[project-chats] could not move side notes of ${processId}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** Artifacts and canvases follow their chats, one scan per (from, to) pair. */
function moveCanvasRecords(deps: ProjectChatOwnershipDeps, moves: ReadonlyArray<{ id: string; from: string; to: string }>): void {
    if (!deps.canvasStore) return;
    const pairs = new Map<string, { from: string; to: string; ids: Set<string> }>();
    for (const move of moves) {
        const key = `${move.from}\n${move.to}`;
        const pair = pairs.get(key) ?? { from: move.from, to: move.to, ids: new Set<string>() };
        pair.ids.add(move.id);
        pairs.set(key, pair);
    }
    for (const { from, to, ids } of pairs.values()) {
        try {
            deps.canvasStore.moveProcessRecords(from, to, ids);
        } catch (err) {
            deps.log?.(`[project-chats] could not move artifacts from ${from}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}

/** How often idle member-repo chats are swept into their projects. */
export const PROJECT_CHATS_RECONCILE_MS = 10 * 60 * 1000;

/**
 * One reconcile at a time: a call while one runs queues a single follow-up,
 * so a burst of project edits costs at most two passes. Errors are logged.
 */
export function createProjectChatReconciler(deps: ProjectChatOwnershipDeps): () => Promise<void> {
    let running: Promise<void> | null = null;
    let again = false;
    const run = async (): Promise<void> => {
        try {
            await reconcileProjectChats(deps);
        } catch (err) {
            deps.log?.(`[project-chats] reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
    return () => {
        if (running) { again = true; return running; }
        running = (async () => {
            do { again = false; await run(); } while (again);
        })().finally(() => { running = null; });
        return running;
    };
}
