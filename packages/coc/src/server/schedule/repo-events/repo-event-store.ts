/**
 * What the repo-event poller keeps across restarts, in the shared
 * `documents` table:
 *
 * - `repo-event-cursors`: per workspace and `owner/repo:kind`, the list's
 *   ETag, when watching started, when it was last read, and item snapshots.
 * - `repo-event-receipts`: one per (schedule, event) that started a run, so a
 *   restart never fires the same event twice. Kept 7 days.
 * - `repo-event-skips`: events that matched a schedule's event kind but
 *   started no run, with the reason. Kept 7 days, newest 200 per schedule.
 * - `repo-event-item-chats`: for `one-per-item` schedules, the chat each PR or
 *   issue uses. Kept 30 days after its last run.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { RepoEventSkip } from '@plusplusoneplusplus/coc-shared/coc';
import { DocumentCollection } from '../../storage/document-collection';
import type { RepoItemSnapshot } from './repo-event-diff';

export interface RepoEventCursor {
    etag?: string;
    /** When this list was first read; items created before it are never "new". */
    baselineAt: string;
    lastPolledAt: string;
    items: Record<string, RepoItemSnapshot>;
}

interface StoredSkip extends RepoEventSkip {
    scheduleId: string;
}

export const REPO_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const ITEM_CHAT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SKIPS_PER_SCHEDULE = 200;

export class RepoEventStore {
    private readonly cursors: DocumentCollection<RepoEventCursor>;
    private readonly receipts: DocumentCollection<{ at: string }>;
    private readonly skips: DocumentCollection<StoredSkip>;
    private readonly itemChats: DocumentCollection<{ processId: string }>;
    private skipSeq = 0;

    constructor(db: NativeDatabase, private readonly now: () => number = Date.now) {
        this.cursors = new DocumentCollection(db, 'repo-event-cursors', now);
        this.receipts = new DocumentCollection(db, 'repo-event-receipts', now);
        this.skips = new DocumentCollection(db, 'repo-event-skips', now);
        this.itemChats = new DocumentCollection(db, 'repo-event-item-chats', now);
    }

    getCursor(workspaceId: string, key: string): RepoEventCursor | undefined {
        return this.cursors.get(workspaceId, key);
    }

    putCursor(workspaceId: string, key: string, cursor: RepoEventCursor): void {
        this.cursors.put(workspaceId, key, cursor);
    }

    /** Drop cursors this workspace no longer polls, so a later re-enable starts from a fresh baseline. */
    retainCursors(workspaceId: string, keep: ReadonlySet<string>): void {
        for (const key of this.cursorKeys(workspaceId)) {
            if (!keep.has(key)) this.cursors.delete(workspaceId, key);
        }
    }

    hasReceipt(workspaceId: string, scheduleId: string, dedupeKey: string): boolean {
        return this.receipts.get(workspaceId, `${scheduleId}|${dedupeKey}`) !== undefined;
    }

    putReceipt(workspaceId: string, scheduleId: string, dedupeKey: string): void {
        this.receipts.put(workspaceId, `${scheduleId}|${dedupeKey}`, { at: new Date(this.now()).toISOString() });
    }

    getItemChat(workspaceId: string, scheduleId: string, itemKey: string): string | undefined {
        return this.itemChats.get(workspaceId, `${scheduleId}|${itemKey}`)?.processId;
    }

    putItemChat(workspaceId: string, scheduleId: string, itemKey: string, processId: string): void {
        this.itemChats.put(workspaceId, `${scheduleId}|${itemKey}`, { processId });
    }

    addSkip(workspaceId: string, scheduleId: string, skip: RepoEventSkip): void {
        const seq = String(this.skipSeq++ % 1_000_000).padStart(6, '0');
        this.skips.put(workspaceId, `${scheduleId}|${skip.at}|${seq}`, { ...skip, scheduleId });
        const mine = this.skipIds(workspaceId, scheduleId);
        for (const id of mine.slice(0, Math.max(0, mine.length - MAX_SKIPS_PER_SCHEDULE))) {
            this.skips.delete(workspaceId, id);
        }
    }

    /** Newest first. */
    listSkips(workspaceId: string, scheduleId: string): RepoEventSkip[] {
        return this.skips.list(workspaceId)
            .filter(s => s.scheduleId === scheduleId)
            .reverse()
            .map(({ scheduleId: _id, ...skip }) => skip);
    }

    /** Forget a deleted schedule's receipts, skips and item chats. */
    removeSchedule(workspaceId: string, scheduleId: string): void {
        for (const id of this.skipIds(workspaceId, scheduleId)) this.skips.delete(workspaceId, id);
        const prefix = `${scheduleId}|`;
        for (const collection of [this.receipts, this.itemChats]) {
            for (const id of collection.listIds(workspaceId)) {
                if (id.startsWith(prefix)) collection.delete(workspaceId, id);
            }
        }
    }

    /** Delete receipts and skips older than the retention window. */
    prune(): void {
        const cutoff = this.now() - REPO_EVENT_RETENTION_MS;
        this.receipts.deleteOlderThan(cutoff);
        this.skips.deleteOlderThan(cutoff);
        this.itemChats.deleteOlderThan(this.now() - ITEM_CHAT_RETENTION_MS);
    }

    private cursorKeys(workspaceId: string): string[] {
        return this.cursors.listIds(workspaceId);
    }

    /** Oldest first (ids sort by time). */
    private skipIds(workspaceId: string, scheduleId: string): string[] {
        const prefix = `${scheduleId}|`;
        return this.skips.listIds(workspaceId).filter(id => id.startsWith(prefix));
    }
}
