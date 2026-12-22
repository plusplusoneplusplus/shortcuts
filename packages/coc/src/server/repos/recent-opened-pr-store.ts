/**
 * The Pull Requests tab's "Recently opened" list.
 *
 * One record per PR in the `recent-opened-prs` collection of the SQLite
 * `documents` table. The workspace id is the PR storage id (the origin id when
 * origin-scoped); each scope keeps its newest MAX_RECENT_OPENED_PULL_REQUESTS.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';
import {
    isPullRequestOriginScoped,
    resolvePullRequestStorageId,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';

export const MAX_RECENT_OPENED_PULL_REQUESTS = 10;
export const MAX_RECENT_PR_TITLE_LENGTH = 500;
export const MAX_RECENT_PR_WEB_URL_LENGTH = 2048;

export interface RecentOpenedPullRequestEntry {
    workspaceId: string;
    repoId: string;
    number: number;
    title: string;
    webUrl?: string;
    openedAt: string;
}

export type RecentOpenedPullRequestValidation =
    | {
        ok: true;
        entry: {
            number: number;
            title: string;
            webUrl?: string;
        };
    }
    | { ok: false; error: string };

function sanitizeWebUrl(value: unknown): { ok: true; webUrl?: string } | { ok: false; error: string } {
    if (value === undefined || value === null) return { ok: true };
    if (typeof value !== 'string') return { ok: false, error: 'webUrl must be a string when provided' };
    const trimmed = value.trim();
    if (!trimmed) return { ok: true };
    if (trimmed.length > MAX_RECENT_PR_WEB_URL_LENGTH) {
        return { ok: false, error: `webUrl must be at most ${MAX_RECENT_PR_WEB_URL_LENGTH} characters` };
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, error: 'webUrl must be a valid URL' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'webUrl must use http or https' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, error: 'webUrl must not contain credentials' };
    }

    parsed.search = '';
    parsed.hash = '';
    return { ok: true, webUrl: parsed.toString() };
}

export function validateRecentOpenedPullRequestInput(input: unknown): RecentOpenedPullRequestValidation {
    if (!input || typeof input !== 'object') {
        return { ok: false, error: 'body must be a JSON object' };
    }

    const body = input as Record<string, unknown>;
    if (!Number.isSafeInteger(body.number) || (body.number as number) <= 0) {
        return { ok: false, error: 'number must be a positive integer' };
    }

    if (typeof body.title !== 'string') {
        return { ok: false, error: 'title must be a non-empty string' };
    }
    const title = body.title.trim();
    if (!title) {
        return { ok: false, error: 'title must be a non-empty string' };
    }
    if (title.length > MAX_RECENT_PR_TITLE_LENGTH) {
        return { ok: false, error: `title must be at most ${MAX_RECENT_PR_TITLE_LENGTH} characters` };
    }

    const webUrlResult = sanitizeWebUrl(body.webUrl);
    if (!webUrlResult.ok) return webUrlResult;

    return {
        ok: true,
        entry: {
            number: body.number as number,
            title,
            webUrl: webUrlResult.webUrl,
        },
    };
}

const COLLECTION = 'recent-opened-prs';

function newestFirst(a: RecentOpenedPullRequestEntry, b: RecentOpenedPullRequestEntry): number {
    return b.openedAt.localeCompare(a.openedAt);
}

export class RecentOpenedPullRequestStore {
    private readonly docs: DocumentCollection<RecentOpenedPullRequestEntry>;

    constructor(db: NativeDatabase) {
        this.docs = new DocumentCollection<RecentOpenedPullRequestEntry>(db, COLLECTION);
    }

    list(workspaceId: string, repoId: string, scope?: PullRequestStorageScopeInput): RecentOpenedPullRequestEntry[] {
        return this.entries(this.scope(workspaceId, repoId, scope)).slice(0, MAX_RECENT_OPENED_PULL_REQUESTS);
    }

    record(
        workspaceId: string,
        repoId: string,
        entry: { number: number; title: string; webUrl?: string },
        options?: { openedAt?: string },
        scope?: PullRequestStorageScopeInput,
    ): RecentOpenedPullRequestEntry[] {
        const s = this.scope(workspaceId, repoId, scope);
        return this.docs.transaction(() => {
            const next: RecentOpenedPullRequestEntry = {
                workspaceId,
                repoId,
                number: entry.number,
                title: entry.title,
                ...(entry.webUrl ? { webUrl: entry.webUrl } : {}),
                openedAt: options?.openedAt ?? this.nextOpenedAt(s),
            };
            this.docs.put(s.storageId, s.id(entry.number), next);
            return this.trim(s);
        });
    }

    remove(workspaceId: string, repoId: string, number: number, scope?: PullRequestStorageScopeInput): RecentOpenedPullRequestEntry[] {
        const s = this.scope(workspaceId, repoId, scope);
        this.docs.delete(s.storageId, s.id(number));
        return this.list(workspaceId, repoId, scope);
    }

    /**
     * Now, or 1 ms after the scope's newest entry when the clock has not moved
     * past it, so entries recorded within one millisecond keep their order.
     */
    private nextOpenedAt(s: Scope): string {
        const now = Date.now();
        const newest = this.entries(s)[0];
        const newestMs = newest ? Date.parse(newest.openedAt) : NaN;
        return new Date(Number.isFinite(newestMs) && newestMs >= now ? newestMs + 1 : now).toISOString();
    }

    /** Entries visible in a scope, newest first. */
    private entries(s: Scope): RecentOpenedPullRequestEntry[] {
        return this.docs.list(s.storageId).filter(s.includes).sort(newestFirst);
    }

    /** Drop entries beyond the cap; returns what is left. */
    private trim(s: Scope): RecentOpenedPullRequestEntry[] {
        const all = this.entries(s);
        for (const stale of all.slice(MAX_RECENT_OPENED_PULL_REQUESTS)) this.docs.delete(s.storageId, s.id(stale.number));
        return all.slice(0, MAX_RECENT_OPENED_PULL_REQUESTS);
    }

    private scope(workspaceId: string, repoId: string, scope?: PullRequestStorageScopeInput): Scope {
        const storageId = resolvePullRequestStorageId(workspaceId, scope);
        const originScoped = isPullRequestOriginScoped(workspaceId, scope);
        return {
            storageId,
            id: number => (originScoped ? String(number) : JSON.stringify([repoId, number])),
            includes: entry => originScoped || (entry.workspaceId === workspaceId && entry.repoId === repoId),
        };
    }
}

interface Scope {
    storageId: string;
    /** Record id of a PR number in this scope. */
    id: (number: number) => string;
    /** Whether a stored entry belongs to this scope. */
    includes: (entry: RecentOpenedPullRequestEntry) => boolean;
}
