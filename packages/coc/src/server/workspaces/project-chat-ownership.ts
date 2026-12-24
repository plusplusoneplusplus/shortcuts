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
import { projectChatOwners, ProjectChatsStore } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { getRepoDataPath } from '../paths';
import { CHAT_PADS_DIR_NAME } from '@plusplusoneplusplus/coc-native';
import { CHAT_SIDENOTES_DIR_NAME, sidenoteFileName } from '@plusplusoneplusplus/coc-native';
import { noteDocumentsWritten } from '@plusplusoneplusplus/coc-native';
import type { CanvasStore } from '../canvas/canvas-store';

export { projectChatOwners };

/** Metadata key naming the repo a chat was moved from. */
export const MIGRATED_FROM_KEY = 'migratedFromWorkspaceId';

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
 * Bring chat ownership in line with the projects: move member repos' idle
 * chats into their project and move chats back whose reason went away.
 * Idempotent; safe to run at startup and after any project change.
 */
export async function reconcileProjectChats(deps: ProjectChatOwnershipDeps): Promise<ReconcileResult> {
    const owners = await projectChatOwners(deps.dataDir, deps.store);
    const registered = (await deps.store.getWorkspaces()).map(ws => ws.id);
    const done = new ProjectChatsStore(deps.store.getDatabase()).reconcile(owners, registered, CHAT_PADS_DIR_NAME);
    if (done.length === 0) return { moved: 0, restored: 0 };
    noteDocumentsWritten();

    for (const move of done) moveSideNotes(deps, move.id, move.from, move.to);
    moveCanvasRecords(deps, done);
    const restored = done.filter(move => move.restored).length;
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
 * `reconcile` is who does the work.
 */
export function createProjectChatReconciler(
    deps: ProjectChatOwnershipDeps, reconcile: () => Promise<ReconcileResult> = () => reconcileProjectChats(deps),
): () => Promise<void> {
    let running: Promise<void> | null = null;
    let again = false;
    const run = async (): Promise<void> => {
        try {
            await reconcile();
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
