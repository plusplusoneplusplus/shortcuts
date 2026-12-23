/**
 * My Work, run natively (`rust/core/src/workspaces/my_work.rs`): the
 * markdown-backed "Today view" and the virtual workspaces that need no repo.
 *
 * The markdown files stay the single source of truth (no task database).
 * Checkbox lines are parsed from `Action Items.md` (flat list plus an optional
 * `## Archive` section) and `Follow Ups.md` (person = `##`/`###` heading), and
 * every change is a minimal line rewrite that preserves the other lines byte
 * for byte. Was coc `server/workspaces/my-work-tasks.ts`, `my-work-ops.ts`,
 * `my-work-workspace.ts` and `global-workspace.ts`.
 */

import * as path from 'node:path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { RepoGroupWorkspace } from './repo-groups';
import { readAnswer } from './workspace-answer';

/** The slice of the addon this capability needs. */
export interface NativeMyWorkAddon {
    myWorkTextRun: typeof Bindings.myWorkTextRun;
    myWorkNotesRun: typeof Bindings.myWorkNotesRun;
    workspaceEnsureRoot: typeof Bindings.workspaceEnsureRoot;
}

const ADDON_FUNCTIONS: readonly (keyof NativeMyWorkAddon)[] = ['myWorkTextRun', 'myWorkNotesRun', 'workspaceEnsureRoot'];

let cached: NativeMyWorkAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeMyWork(): NativeMyWorkAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeMyWorkAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the My Work capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ---------------------------------------------------------------- tasks

export interface MyWorkTask {
    /**
     * Addresses the line within one reading of the file. It hashes the raw
     * line, metadata included, so any edit changes it: callers refetch.
     */
    id: string;
    /** Display text: the checkbox line with its inline metadata removed. */
    text: string;
    checked: boolean;
    /** Follow-ups only: the person heading the item is grouped under. */
    person?: string;
    /** ISO date of the `## Synced <date>` heading the item sits under. */
    addedAt?: string;
    /** ISO date from an inline `@due(YYYY-MM-DD)`. */
    due?: string;
    /** Inline `#tag` labels, without the leading `#`. Absent when none. */
    tags?: string[];
    /** URL from an inline `[↗](url)` link back to the item's source. */
    sourceUrl?: string;
}

export interface MyWorkTasks {
    actionItems: MyWorkTask[];
    followUps: MyWorkTask[];
}

export interface MyWorkTaskPatch {
    checked?: boolean;
    text?: string;
    /**
     * Set (`YYYY-MM-DD`) or clear (`null`) the line's `@due(...)`, leaving the
     * rest of the line alone. This is how snooze/defer works: pushing the due
     * date out drops the item from the urgent bucket until the date arrives,
     * so the user never has to tick a box they did not actually do.
     */
    due?: string | null;
}

export interface MyWorkOps {
    /** Both lists, parsed fresh from disk. */
    listTasks(): Promise<MyWorkTasks>;
    /** Rewrite one line; false when no line has that id any more. */
    patchTask(id: string, patch: MyWorkTaskPatch): Promise<boolean>;
    /** Append an action item, or a follow-up under `person`'s heading. */
    addTask(input: { text: string; person?: string }): Promise<{ id: string }>;
    /** Move every checked action item under `## Archive`. */
    archiveChecked(): Promise<number>;
}

/** The local calendar day, which gives the year-less `## Synced Aug 12` headings their year. */
function localDay(now: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Task-list operations on the My Work notes. */
export function createMyWorkOps(dataDir: string): MyWorkOps {
    const notes = path.join(dataDir, 'repos', MY_WORK_WORKSPACE_ID, 'notes');
    const run = async <T>(op: string, args: object = {}): Promise<T> =>
        readAnswer(await loadNativeMyWork().myWorkNotesRun(notes, JSON.stringify({ op, today: localDay(new Date()), ...args })));
    return {
        listTasks: () => run('list'),
        patchTask: (id, patch) => run('patch', { id, patch }),
        addTask: ({ text, person }) => run('add', { text, person }),
        archiveChecked: () => run('archive'),
    };
}

/** One operation on note text (`parse`, `patch`, `add`, `archive`, `formatLine`), without the files. */
export function runMyWorkText<T>(op: { op: string; [key: string]: unknown }, now: Date = new Date()): T {
    return readAnswer(loadNativeMyWork().myWorkTextRun(JSON.stringify({ today: localDay(now), ...op })));
}

// ---------------------------------------------------------------- workspaces

export const MY_WORK_WORKSPACE_ID = 'my_work';
export const MY_WORK_WORKSPACE_NAME = 'My Work';

export const GLOBAL_WORKSPACE_ID = 'global-workspace-00';
export const GLOBAL_WORKSPACE_NAME = 'Global';

type Registry = { registerWorkspace(workspace: RepoGroupWorkspace): Promise<unknown> };

function ensureRoot(root: string, seedMyWork: boolean): boolean {
    return readAnswer(loadNativeMyWork().workspaceEnsureRoot(root, seedMyWork));
}

/**
 * Seed the My Work default notes (and the `Weekly` folder), but only while
 * `notes/` does not exist, so deleting an individual note never brings it
 * back. Returns whether it seeded.
 */
export function seedMyWorkDefaultNotes(rootPath: string): boolean {
    return ensureRoot(rootPath, true);
}

/**
 * Ensure the My Work folder exists and is registered in the store. Idempotent.
 * Notes are seeded only when `enabled` (see {@link seedMyWorkDefaultNotes});
 * registering never creates `notes/`, whose absence marks the first run.
 */
export async function ensureMyWorkWorkspace(dataDir: string, store: Registry, enabled = false): Promise<RepoGroupWorkspace> {
    const rootPath = path.join(dataDir, 'repos', MY_WORK_WORKSPACE_ID);
    ensureRoot(rootPath, enabled);
    const workspace = { id: MY_WORK_WORKSPACE_ID, name: MY_WORK_WORKSPACE_NAME, rootPath, virtual: true };
    await store.registerWorkspace(workspace);
    return workspace;
}

/**
 * Ensure the global workspace, the default queue for tasks not tied to any
 * repo, has its folder and is registered in the store. Idempotent.
 */
export async function ensureGlobalWorkspace(dataDir: string, store: Registry): Promise<RepoGroupWorkspace> {
    const rootPath = path.join(dataDir, 'global-workspace');
    ensureRoot(rootPath, false);
    const workspace = { id: GLOBAL_WORKSPACE_ID, name: GLOBAL_WORKSPACE_NAME, rootPath, virtual: true };
    await store.registerWorkspace(workspace);
    return workspace;
}
