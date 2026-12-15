/**
 * useDraftStore — localStorage-backed draft persistence for chat input.
 *
 * Key: `coc-chat-drafts` → `{ [taskId]: { text, mode, updatedAt, modelOverride? } }`
 * Provides `getDraft`, `setDraft`, `clearDraft`, and `pruneExpired`.
 * All operations are wrapped in try/catch to gracefully handle quota
 * errors or disabled storage.
 *
 * Also used by NewChatArea with a synthetic key `new-chat:<workspaceId>`
 * so unsent new-chat drafts survive page refreshes.
 */

import { recoverPendingSends } from './pendingSendStore';

export interface Draft {
    text: string;
    mode: string;
    updatedAt: number;
    /** Optional model override persisted alongside the draft. */
    modelOverride?: string | null;
    /**
     * Optional reasoning-effort override persisted alongside the draft.
     * One of `'low' | 'medium' | 'high' | 'xhigh'`. When unset, the executor falls
     * back to the per-model persisted preference, then the SDK default.
     */
    effortOverride?: 'low' | 'medium' | 'high' | 'xhigh' | null;
}

type DraftMap = Record<string, Draft>;

const STORAGE_KEY = 'coc-chat-drafts';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readMap(): DraftMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return {};
        return JSON.parse(raw) as DraftMap;
    } catch {
        return {};
    }
}

function writeMap(map: DraftMap): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    } catch {
        // Quota exceeded or storage disabled — silently ignore.
    }
}

export function getDraft(taskId: string): Draft | null {
    const map = readMap();
    try {
        recoverPendingSends(taskId, recovered => {
            map[taskId] = {
                ...map[taskId], mode: map[taskId]?.mode ?? 'ask', updatedAt: Date.now(),
                text: [map[taskId]?.text, ...recovered].filter(Boolean).join('\n\n'),
            };
            localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
        });
    } catch (error) {
        console.error('Could not recover pending chat messages', error);
    }
    return map[taskId] ?? null;
}

/** Empty text delegates to clearDraft instead of storing a blank entry. */
export function setDraft(
    taskId: string,
    text: string,
    mode: string,
    modelOverride?: string | null,
    effortOverride?: 'low' | 'medium' | 'high' | 'xhigh' | null,
): void {
    if (!text) {
        clearDraft(taskId);
        return;
    }
    const map = readMap();
    map[taskId] = {
        text,
        mode,
        updatedAt: Date.now(),
        ...(modelOverride ? { modelOverride } : {}),
        ...(effortOverride ? { effortOverride } : {}),
    };
    writeMap(map);
}

export function clearDraft(taskId: string): void {
    const map = readMap();
    if (!(taskId in map)) return;
    delete map[taskId];
    writeMap(map);
}

/** Remove all draft entries older than TTL_MS. Call once on app init. */
export function pruneExpired(): void {
    const map = readMap();
    const now = Date.now();
    let changed = false;
    for (const key of Object.keys(map)) {
        if (now - map[key].updatedAt > TTL_MS) {
            delete map[key];
            changed = true;
        }
    }
    if (changed) writeMap(map);
}

/** Build the localStorage draft key used by NewChatArea for a given workspace. */
export function newChatDraftKey(workspaceId?: string): string {
    return `new-chat:${workspaceId ?? '__global__'}`;
}
