/**
 * Notes roots of a workspace: the default managed root, task-derived roots and
 * repo folders added as roots (the `additionalNotesRoots` preference). Served
 * over FileService ListRoots / CreateRoot / DeleteRoot.
 */

import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { readRepoPreferences, writeRepoPreferences } from '../preferences-handler';
import {
    canonicalizeExistingNotesDirectory,
    DEFAULT_ROOT_ID,
    discoverTaskDerivedNotesRoots,
    MAX_ADDITIONAL_NOTES_ROOTS,
    validateNotesRootPath,
} from './notes-root-resolver';
import { taskRootPathComparisonKey } from '../tasks/task-root-resolver';

export interface NotesRootEntry {
    /** 'default' for the managed root, or the relative path for repo-folder roots. */
    rootId: string;
    label: string;
    /** The default managed root (always present, cannot be removed). */
    isDefault: boolean;
    /** Task-derived collections are managed through task settings. */
    isProtected?: boolean;
}

export type NotesRootErrorKind = 'not-found' | 'invalid' | 'exists';

export class NotesRootError extends Error {
    constructor(readonly kind: NotesRootErrorKind, message: string) {
        super(message);
        this.name = 'NotesRootError';
    }
}

export interface NotesRootOps {
    list(workspaceId: string): Promise<{ roots: NotesRootEntry[]; maxAdditionalRoots: number }>;
    add(workspaceId: string, rootPath: string): Promise<NotesRootEntry>;
    remove(workspaceId: string, rootPath: string): Promise<void>;
}

const normalize = (rootPath: string) => rootPath.replace(/\\/g, '/').replace(/\/+$/, '');

export function createNotesRootOps(store: Pick<ProcessStore, 'getWorkspaces'>, dataDir: string): NotesRootOps {
    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        const ws = (await store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new NotesRootError('not-found', 'Workspace not found');}
        return ws;
    };

    return {
        async list(workspaceId) {
            const ws = await workspace(workspaceId);
            const additional = readRepoPreferences(dataDir, ws.id).additionalNotesRoots ?? [];
            const taskRoots = discoverTaskDerivedNotesRoots(dataDir, ws.id, ws.rootPath);
            const taskRootPaths = new Set(taskRoots.map(root => taskRootPathComparisonKey(root.absolutePath)));
            const visibleAdditional = additional.filter(rootPath => {
                const canonicalPath = canonicalizeExistingNotesDirectory(path.resolve(ws.rootPath, rootPath));
                return !canonicalPath || !taskRootPaths.has(taskRootPathComparisonKey(canonicalPath));
            });
            const roots: NotesRootEntry[] = [
                { rootId: DEFAULT_ROOT_ID, label: 'Notes', isDefault: true },
                ...taskRoots.map(root => ({ rootId: root.rootId, label: root.label, isDefault: false, isProtected: true })),
                ...visibleAdditional.map(r => ({ rootId: r, label: r, isDefault: false })),
            ];
            return { roots, maxAdditionalRoots: MAX_ADDITIONAL_NOTES_ROOTS };
        },

        async add(workspaceId, rootPath) {
            const ws = await workspace(workspaceId);
            if (!rootPath.trim()) {throw new NotesRootError('invalid', 'Missing required field: rootPath');}
            const validationError = validateNotesRootPath(rootPath);
            if (validationError) {throw new NotesRootError('invalid', validationError);}
            const normalized = normalize(rootPath);
            const prefs = readRepoPreferences(dataDir, ws.id);
            const existing = prefs.additionalNotesRoots ?? [];
            if (existing.includes(normalized)) {
                throw new NotesRootError('exists', `Root '${normalized}' is already configured.`);
            }
            if (existing.length >= MAX_ADDITIONAL_NOTES_ROOTS) {
                throw new NotesRootError('invalid', `Maximum of ${MAX_ADDITIONAL_NOTES_ROOTS} additional roots allowed.`);
            }
            writeRepoPreferences(dataDir, ws.id, { ...prefs, additionalNotesRoots: [...existing, normalized] });
            return { rootId: normalized, label: normalized, isDefault: false };
        },

        async remove(workspaceId, rootPath) {
            const ws = await workspace(workspaceId);
            const normalized = normalize(rootPath);
            if (!normalized.trim() || normalized === DEFAULT_ROOT_ID) {
                throw new NotesRootError('invalid', 'Cannot remove the default managed root.');
            }
            if (discoverTaskDerivedNotesRoots(dataDir, ws.id, ws.rootPath).some(root => root.rootId === normalized)) {
                throw new NotesRootError('invalid', 'Task-derived Notes roots are protected and managed through task settings.');
            }
            const prefs = readRepoPreferences(dataDir, ws.id);
            const existing = prefs.additionalNotesRoots ?? [];
            if (!existing.includes(normalized)) {
                throw new NotesRootError('not-found', `Root '${normalized}' is not configured.`);
            }
            writeRepoPreferences(dataDir, ws.id, { ...prefs, additionalNotesRoots: existing.filter(r => r !== normalized) });
        },
    };
}
