/**
 * Turns two snapshots of a repo's list endpoint into repo events.
 *
 * The poller reads the newest page of a list (PRs, issues, releases or
 * workflow runs, sorted by most recent first) and keeps a compact snapshot of
 * every item it has seen. Comparing an item with its previous snapshot tells
 * what changed: a new head SHA is `synchronize`, a new label is `labeled`,
 * and so on, named like GitHub's webhook actions. Pure: no I/O, no clock.
 */

import * as crypto from 'crypto';
import type { RepoEvent, RepoEventKind } from '@plusplusoneplusplus/coc-shared/coc';

/** One list item, normalized across kinds. Free text is untrusted. */
export interface RepoItem {
    /** PR or issue number; release or workflow run id. */
    id: number;
    url: string;
    createdAt: string;
    /**
     * When the item last changed. Absent when the provider does not say
     * (Azure DevOps PRs): the diff then uses when a poll first saw the change.
     */
    updatedAt?: string;
    /** PR/issue: open | closed. Release: draft | published. Workflow run: its status. */
    state: string;
    author?: string;
    title?: string;
    body?: string;
    labels?: string[];
    assignees?: string[];
    merged?: boolean;
    draft?: boolean;
    base?: string;
    head?: string;
    headSha?: string;
    tag?: string;
    workflow?: string;
    conclusion?: string;
    branch?: string;
}

/** What is kept of an item between polls: enough to diff, no free text. */
export interface RepoItemSnapshot {
    state: string;
    createdAt: string;
    updatedAt: string;
    contentHash: string;
    merged?: boolean;
    draft?: boolean;
    headSha?: string;
    labels?: string[];
    assignees?: string[];
}

/** Snapshots older than this are dropped; items created before it never count as new. */
export const SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Most items kept per snapshot; the least recently updated go first. */
export const MAX_SNAPSHOT_ITEMS = 1000;

export function snapshotItem(item: RepoItem): RepoItemSnapshot {
    const snap: RepoItemSnapshot = {
        state: item.state,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt ?? item.createdAt,
        contentHash: crypto.createHash('sha1').update(`${item.title ?? ''}\0${item.body ?? ''}`).digest('hex'),
    };
    if (item.merged !== undefined) snap.merged = item.merged;
    if (item.draft !== undefined) snap.draft = item.draft;
    if (item.headSha !== undefined) snap.headSha = item.headSha;
    if (item.labels !== undefined) snap.labels = [...item.labels].sort();
    if (item.assignees !== undefined) snap.assignees = [...item.assignees].sort();
    return snap;
}

type DatedRepoItem = RepoItem & { updatedAt: string };

/**
 * Give an undated item a time: its creation when new, the previous time when
 * nothing tracked changed, else now.
 */
function dated(item: RepoItem, before: RepoItemSnapshot | undefined, nowIso: string): DatedRepoItem {
    if (item.updatedAt) return item as DatedRepoItem;
    if (!before) return { ...item, updatedAt: item.createdAt };
    const unchanged = { ...item, updatedAt: before.updatedAt };
    return JSON.stringify(snapshotItem(unchanged)) === JSON.stringify(before) ? unchanged : { ...item, updatedAt: nowIso };
}

export interface DiffInput {
    kind: RepoEventKind;
    /** `owner/repo`. */
    repo: string;
    previous: Record<string, RepoItemSnapshot>;
    page: RepoItem[];
    /** Items missing from `previous` count as new only if created at or after this time. */
    newSince: string;
    /** Now, for pruning. */
    nowMs: number;
}

export interface DiffResult {
    events: RepoEvent[];
    snapshot: Record<string, RepoItemSnapshot>;
}

export function diffRepoItems(input: DiffInput): DiffResult {
    const { kind, repo, previous, page, newSince } = input;
    const events: RepoEvent[] = [];
    const snapshot: Record<string, RepoItemSnapshot> = { ...previous };

    const nowIso = new Date(input.nowMs).toISOString();
    for (const raw of page) {
        const key = String(raw.id);
        const before = previous[key];
        const item = dated(raw, before, nowIso);
        const after = snapshotItem(item);
        snapshot[key] = after;
        const emit = (action: string, detail: Partial<RepoEvent> = {}, discriminator = item.updatedAt): void => {
            events.push({
                ...toEventFields(kind, repo, item),
                action,
                occurredAt: action === 'opened' || action === 'created' ? item.createdAt : item.updatedAt,
                dedupeKey: `${repo}:${kind}:${item.id}:${action}:${discriminator}`,
                ...detail,
            });
        };
        if (!before) {
            if (item.createdAt >= newSince) emitNew(kind, item, emit);
            continue;
        }
        if (before.updatedAt === after.updatedAt && before.state === after.state && before.headSha === after.headSha) {
            continue;
        }
        emitChanges(kind, item, before, after, emit);
    }

    if (kind === 'release') {
        // Releases list newest first. One missing from the page but newer than
        // the oldest one on it was deleted (older ones may just be off the page).
        const oldestOnPage = page.reduce<string | undefined>(
            (min, item) => (min === undefined || item.createdAt < min ? item.createdAt : min), undefined);
        const onPage = new Set(page.map(item => String(item.id)));
        for (const [key, snap] of Object.entries(previous)) {
            if (onPage.has(key) || (oldestOnPage !== undefined && snap.createdAt < oldestOnPage)) continue;
            delete snapshot[key];
            events.push({
                event: 'release', action: 'deleted', repo, number: Number(key),
                url: `https://github.com/${repo}/releases`, occurredAt: new Date(input.nowMs).toISOString(),
                dedupeKey: `${repo}:release:${key}:deleted:`,
            });
        }
    }

    return { events, snapshot: prune(snapshot, input.nowMs) };
}

type Emit = (action: string, detail?: Partial<RepoEvent>, discriminator?: string) => void;

function emitNew(kind: RepoEventKind, item: DatedRepoItem, emit: Emit): void {
    switch (kind) {
        case 'pull_request':
        case 'issues':
            emit('opened', {}, item.createdAt);
            return;
        case 'release':
            emit('created', {}, item.createdAt);
            if (item.state === 'published') emit('published', {}, item.createdAt);
            return;
        case 'workflow_run':
            if (item.state === 'completed') emit('completed', {}, item.createdAt);
            return;
    }
}

function emitChanges(kind: RepoEventKind, item: DatedRepoItem, before: RepoItemSnapshot, after: RepoItemSnapshot, emit: Emit): void {
    if (kind === 'workflow_run') {
        if (before.state !== 'completed' && after.state === 'completed') emit('completed');
        return;
    }
    if (kind === 'release') {
        if (before.state === 'draft' && after.state === 'published') emit('published');
        else if (before.contentHash !== after.contentHash) emit('edited');
        return;
    }

    // Pull requests and issues.
    if (before.state === 'open' && after.state === 'closed') {
        emit(after.merged ? 'merged' : 'closed');
    } else if (before.state === 'closed' && after.state === 'open') {
        emit('reopened');
    }
    if (kind === 'pull_request') {
        if (after.state === 'open' && after.headSha && before.headSha && after.headSha !== before.headSha) {
            emit('synchronize', {}, after.headSha);
        }
        if (before.draft === true && after.draft === false) emit('ready_for_review');
        if (before.draft === false && after.draft === true) emit('converted_to_draft');
    }
    for (const label of added(before.labels, after.labels)) emit('labeled', { label }, `${label}@${item.updatedAt}`);
    for (const label of added(after.labels, before.labels)) emit('unlabeled', { label }, `${label}@${item.updatedAt}`);
    if (kind === 'issues') {
        for (const assignee of added(before.assignees, after.assignees)) {
            emit('assigned', { assignee }, `${assignee}@${item.updatedAt}`);
        }
    }
    if (before.contentHash !== after.contentHash) emit('edited');
}

function added(from: string[] | undefined, to: string[] | undefined): string[] {
    const had = new Set(from ?? []);
    return (to ?? []).filter(v => !had.has(v));
}

function toEventFields(kind: RepoEventKind, repo: string, item: RepoItem): Omit<RepoEvent, 'action' | 'occurredAt' | 'dedupeKey'> {
    const fields: Omit<RepoEvent, 'action' | 'occurredAt' | 'dedupeKey'> = { event: kind, repo, number: item.id, url: item.url };
    const optional = ['author', 'title', 'body', 'base', 'head', 'headSha', 'labels', 'draft', 'merged', 'tag', 'workflow', 'conclusion', 'branch'] as const;
    for (const key of optional) {
        if (item[key] !== undefined) (fields as Record<string, unknown>)[key] = item[key];
    }
    return fields;
}

function prune(snapshot: Record<string, RepoItemSnapshot>, nowMs: number): Record<string, RepoItemSnapshot> {
    const cutoff = new Date(nowMs - SNAPSHOT_RETENTION_MS).toISOString();
    const kept = Object.entries(snapshot)
        .filter(([, snap]) => snap.updatedAt >= cutoff)
        .sort(([, a], [, b]) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
        .slice(0, MAX_SNAPSHOT_ITEMS);
    return Object.fromEntries(kept);
}
