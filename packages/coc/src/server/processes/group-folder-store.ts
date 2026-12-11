/**
 * Group → chat-folder membership, stored per workspace in the `documents` table.
 *
 * A chat *group* (a Ralph session, a spawned tree, a for-each run, a
 * map-reduce run) is not a process, so it has no row to hang a
 * `task_group_members` link off. Filing a group by writing one membership row
 * per child would also be wrong twice over: children enqueued after the move
 * would not inherit the folder, and the folder's member count would jump by N
 * instead of 1.
 *
 * So membership is keyed on the group itself — `"<type>:<groupId>" -> folderId`
 * — which makes inheritance a read-time resolution rather than a write. The
 * shape deliberately mirrors `group-pin-store.ts`, the other sidecar that
 * addresses rendered parent rows rather than processes.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '../storage/document-collection';

/**
 * The group types a folder can hold. Unlike the pin store's open namespace,
 * this set is closed: an unknown type is a client bug, and accepting it would
 * silently strand a folder assignment no renderer can ever resolve.
 */
export const GROUP_FOLDER_TYPES = [
    'ralph-session',
    'spawned-tree',
    'for-each-run',
    'map-reduce-run',
] as const;

export type GroupFolderType = (typeof GROUP_FOLDER_TYPES)[number];

/** One filed group, as it goes over the wire. */
export interface GroupFolderAssignment {
    type: GroupFolderType;
    groupId: string;
    folderId: string;
    updatedAt: string;
}

/** Legacy per-workspace JSON file, imported once into the `documents` table. */
const LEGACY_GROUP_FOLDERS_FILE = 'group-folders.json';

export function getGroupFolderKey(type: GroupFolderType, groupId: string): string {
    return `${type}:${groupId}`;
}

/** Split a stored key back into its parts. `groupId` may itself contain ':'. */
export function parseGroupFolderKey(key: string): { type: GroupFolderType; groupId: string } | undefined {
    const separator = key.indexOf(':');
    if (separator <= 0) return undefined;
    const type = normalizeGroupFolderType(key.slice(0, separator));
    const groupId = normalizeGroupFolderId(key.slice(separator + 1));
    if (!type || !groupId) return undefined;
    return { type, groupId };
}

export function normalizeGroupFolderType(value: unknown): GroupFolderType | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return (GROUP_FOLDER_TYPES as readonly string[]).includes(trimmed)
        ? (trimmed as GroupFolderType)
        : undefined;
}

export function normalizeGroupFolderId(groupId: unknown): string | undefined {
    if (typeof groupId !== 'string') return undefined;
    const trimmed = groupId.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Group → folder assignments, one `group-folders` record per filed group in
 * the shared `documents` table, keyed `"<type>:<groupId>"`. A workspace's
 * legacy `group-folders.json` is imported once on first access, then deleted.
 */
export class GroupFolderStore {
    private readonly records: DocumentCollection<GroupFolderAssignment>;
    private readonly imported = new Set<string>();

    constructor(db: NativeDatabase, private readonly dataDir: string) {
        this.records = new DocumentCollection<GroupFolderAssignment>(db, 'group-folders');
    }

    /** Every filed group in the workspace, ordered by key. */
    listAssignments(workspaceId: string): GroupFolderAssignment[] {
        return this.read(workspaceId)
            .sort((a, b) => getGroupFolderKey(a.type, a.groupId).localeCompare(getGroupFolderKey(b.type, b.groupId)));
    }

    /** The raw `"<type>:<groupId>" -> folderId` map, as the SPA consumes it. */
    getFolderMap(workspaceId: string): Record<string, string> {
        return Object.fromEntries(this.read(workspaceId).map(a => [getGroupFolderKey(a.type, a.groupId), a.folderId]));
    }

    getFolderId(workspaceId: string, type: GroupFolderType, groupId: string): string | undefined {
        this.importLegacy(workspaceId);
        return this.records.get(workspaceId, getGroupFolderKey(type, groupId))?.folderId;
    }

    setFolder(
        workspaceId: string,
        type: GroupFolderType,
        groupId: string,
        folderId: string,
        updatedAt: string,
    ): GroupFolderAssignment {
        this.importLegacy(workspaceId);
        const assignment: GroupFolderAssignment = { type, groupId, folderId, updatedAt };
        this.records.put(workspaceId, getGroupFolderKey(type, groupId), assignment);
        return assignment;
    }

    clearFolder(workspaceId: string, type: GroupFolderType, groupId: string): void {
        this.importLegacy(workspaceId);
        this.records.delete(workspaceId, getGroupFolderKey(type, groupId));
    }

    /**
     * Unfile every group pointing at `folderId` and report their keys. Called
     * when the folder itself is deleted, so a deleted folder never leaves
     * groups stranded in an id that resolves to nothing.
     */
    clearFolderEverywhere(workspaceId: string, folderId: string): string[] {
        return this.records.transaction(() => {
            const removed = this.read(workspaceId)
                .filter(a => a.folderId === folderId)
                .map(a => getGroupFolderKey(a.type, a.groupId));
            for (const key of removed) this.records.delete(workspaceId, key);
            return removed;
        });
    }

    private read(workspaceId: string): GroupFolderAssignment[] {
        this.importLegacy(workspaceId);
        return this.records.list(workspaceId);
    }

    private importLegacy(workspaceId: string): void {
        if (this.imported.has(workspaceId)) return;
        this.records.importLegacyFile(workspaceId, getRepoDataPath(this.dataDir, workspaceId, LEGACY_GROUP_FOLDERS_FILE), raw => {
            const state = raw as { workspaceId?: unknown; updatedAt?: unknown; groups?: unknown };
            if (state.workspaceId !== workspaceId || !state.groups || typeof state.groups !== 'object' || Array.isArray(state.groups)) {
                throw new Error(`Invalid group folder state for ${workspaceId}`);
            }
            const updatedAt = typeof state.updatedAt === 'string' ? state.updatedAt : '';
            // Entries whose key or value no longer parses are dropped rather than
            // thrown on: a rename of a group type must not brick the sidebar.
            const records: Array<[string, GroupFolderAssignment]> = [];
            for (const [key, folderId] of Object.entries(state.groups as Record<string, unknown>)) {
                const parsed = parseGroupFolderKey(key);
                if (!parsed || typeof folderId !== 'string' || folderId.length === 0) continue;
                records.push([getGroupFolderKey(parsed.type, parsed.groupId), { ...parsed, folderId, updatedAt }]);
            }
            return records;
        });
        this.imported.add(workspaceId);
    }
}
