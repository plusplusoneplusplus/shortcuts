import { randomUUID } from 'crypto';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../storage/document-collection';

export type TeamsAttemptStage = 'started' | 'authenticating' | 'resolving' | 'starting-polling' | 'connected';
export type TeamsAttemptResult = 'disconnected' | 'superseded' | 'failed' | 'interrupted';
export type TeamsFailureCategory = 'configuration' | 'authentication' | 'resolution' | 'polling' | 'unknown';
export type TeamsEventType = 'poll-failed' | 'inbound-observed' | 'inbound-skipped'
    | 'dispatch-command' | 'dispatch-queued' | 'dispatch-follow-up' | 'dispatch-failed'
    | 'reply-attempt' | 'reply-accepted' | 'reply-rejected';
export type TeamsSkipReason = 'initial' | 'unchanged' | 'own' | 'empty' | 'bot';
export type TeamsActivityFailureCategory = 'polling' | 'dispatch' | 'send';
export interface TeamsAttemptEvent {
    at: string;
    type: TeamsEventType;
    category?: TeamsSkipReason | TeamsActivityFailureCategory;
}

export interface TeamsAttempt {
    id: string;
    startedAt: string;
    phases: Array<{ stage: TeamsAttemptStage; at: string }>;
    endedAt?: string;
    result?: TeamsAttemptResult;
    failureCategory?: TeamsFailureCategory;
    stage: TeamsAttemptStage;
    events: TeamsAttemptEvent[];
    totals: Record<string, number>;
    pollSuccessCount: number;
    lastPollSuccessAt?: string;
    lastSendSuccessAt?: string;
    pollDegraded: boolean;
    sendDegraded: boolean;
    degraded: boolean;
}

type AttemptRecord = Omit<TeamsAttempt, 'stage' | 'degraded'>;
/** `seq` orders attempts (newest first) even when two start in the same millisecond. */
type StoredAttempt = AttemptRecord & { seq: number };
const EVENTS: TeamsEventType[] = ['poll-failed', 'inbound-observed', 'inbound-skipped',
    'dispatch-command', 'dispatch-queued', 'dispatch-follow-up', 'dispatch-failed',
    'reply-attempt', 'reply-accepted', 'reply-rejected'];
const SKIP_REASONS: TeamsSkipReason[] = ['initial', 'unchanged', 'own', 'empty', 'bot'];
const FAILURE_EVENTS: Partial<Record<TeamsEventType, TeamsActivityFailureCategory>> = {
    'poll-failed': 'polling', 'dispatch-failed': 'dispatch', 'reply-rejected': 'send',
};
const MAX_EVENTS = 100;
const MAX_COMPLETED = 200;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const COLLECTION = 'teams-attempts';
/** Attempt history belongs to the machine, not to a workspace. */
const GLOBAL = '';

/**
 * Server-global, privacy-allowlisted history of normal Teams bridge connections.
 * One record per attempt in the `teams-attempts` collection of the SQLite
 * `documents` table, newest first in memory; each change writes only the
 * attempt it touched.
 */
export class TeamsAttemptStore {
    private readonly docs: DocumentCollection<StoredAttempt>;
    private attempts: StoredAttempt[];
    private activeId: string | null = null;

    constructor(db: NativeDatabase, private readonly now: () => Date = () => new Date()) {
        this.docs = new DocumentCollection<StoredAttempt>(db, COLLECTION);
        this.attempts = this.docs.list(GLOBAL).sort((a, b) => b.seq - a.seq);
        const interruptedAt = this.now().toISOString();
        for (const attempt of this.attempts) {
            if (!attempt.endedAt) {
                attempt.endedAt = interruptedAt;
                attempt.result = 'interrupted';
                this.save(attempt);
            }
        }
        this.prune();
    }

    list(): TeamsAttempt[] {
        this.prune();
        return this.attempts.map(a => ({
            id: a.id, startedAt: a.startedAt, phases: a.phases.map(p => ({ stage: p.stage, at: p.at })),
            stage: a.phases[a.phases.length - 1].stage,
            ...(a.endedAt ? { endedAt: a.endedAt, result: a.result } : {}),
            ...(a.failureCategory ? { failureCategory: a.failureCategory } : {}),
            events: a.events.map(e => ({ at: e.at, type: e.type, ...(e.category ? { category: e.category } : {}) })),
            totals: { ...a.totals },
            pollSuccessCount: a.pollSuccessCount,
            ...(a.lastPollSuccessAt ? { lastPollSuccessAt: a.lastPollSuccessAt } : {}),
            ...(a.lastSendSuccessAt ? { lastSendSuccessAt: a.lastSendSuccessAt } : {}),
            pollDegraded: a.pollDegraded, sendDegraded: a.sendDegraded,
            degraded: a.pollDegraded || a.sendDegraded,
        }));
    }

    start(): string {
        if (this.activeId) this.finish(this.activeId, 'superseded');
        const id = randomUUID();
        const at = this.now().toISOString();
        const seq = (this.attempts[0]?.seq ?? 0) + 1;
        const attempt: StoredAttempt = { id, seq, startedAt: at, phases: [{ stage: 'started', at }],
            events: [], totals: {}, pollSuccessCount: 0, pollDegraded: false, sendDegraded: false };
        this.attempts.unshift(attempt);
        this.activeId = id;
        this.save(attempt);
        this.prune();
        return id;
    }

    phase(id: string, stage: Exclude<TeamsAttemptStage, 'started'>): void {
        const attempt = this.getActive(id);
        if (!attempt) return;
        attempt.phases.push({ stage, at: this.now().toISOString() });
        this.save(attempt);
    }

    finish(id: string, result: TeamsAttemptResult, category?: TeamsFailureCategory): void {
        const attempt = this.getActive(id);
        if (!attempt) return;
        attempt.endedAt = this.now().toISOString();
        attempt.result = result;
        if (category) attempt.failureCategory = category;
        this.activeId = null;
        this.save(attempt);
        this.prune();
    }

    poll(id: string, outcome: 'success' | 'failure'): void {
        const attempt = this.getActive(id);
        if (!attempt) return;
        if (outcome === 'success') {
            attempt.pollSuccessCount = Math.min(Number.MAX_SAFE_INTEGER, attempt.pollSuccessCount + 1);
            this.increment(attempt, 'poll-success');
            attempt.lastPollSuccessAt = this.now().toISOString();
            attempt.pollDegraded = false;
        } else {
            attempt.pollDegraded = true;
            this.append(attempt, 'poll-failed');
        }
        this.save(attempt);
    }

    send(id: string, outcome: 'accepted' | 'rejected'): void {
        const attempt = this.getActive(id);
        if (!attempt) return;
        attempt.sendDegraded = outcome === 'rejected';
        if (outcome === 'accepted') attempt.lastSendSuccessAt = this.now().toISOString();
        this.append(attempt, outcome === 'accepted' ? 'reply-accepted' : 'reply-rejected');
        this.save(attempt);
    }

    event(id: string, type: TeamsEventType, reason?: TeamsSkipReason): void {
        const attempt = this.getActive(id);
        if (!attempt || !EVENTS.includes(type)) return;
        this.append(attempt, type, type === 'inbound-skipped' && reason && SKIP_REASONS.includes(reason) ? reason : undefined);
        this.save(attempt);
    }

    private append(attempt: StoredAttempt, type: TeamsEventType, category?: TeamsSkipReason): void {
        const safeCategory = category ?? FAILURE_EVENTS[type];
        attempt.events.push({ at: this.now().toISOString(), type, ...(safeCategory ? { category: safeCategory } : {}) });
        this.increment(attempt, type);
        if (attempt.events.length > MAX_EVENTS) attempt.events.shift();
    }

    private increment(attempt: StoredAttempt, key: string): void {
        attempt.totals[key] = Math.min(Number.MAX_SAFE_INTEGER, (attempt.totals[key] ?? 0) + 1);
    }

    private getActive(id: string): StoredAttempt | undefined {
        return this.activeId === id ? this.attempts.find(a => a.id === id) : undefined;
    }

    /** Drop attempts past retention or beyond the completed cap, in memory and in the database. */
    private prune(): void {
        const cutoff = this.now().getTime() - RETENTION_MS;
        let completed = 0;
        const kept: StoredAttempt[] = [];
        const dropped: string[] = [];
        for (const a of this.attempts) {
            if (!a.endedAt || (Date.parse(a.endedAt) >= cutoff && ++completed <= MAX_COMPLETED)) kept.push(a);
            else dropped.push(a.id);
        }
        if (!dropped.length) return;
        this.attempts = kept;
        this.docs.transaction(() => { for (const id of dropped) this.docs.delete(GLOBAL, id); });
    }

    private save(attempt: StoredAttempt): void {
        this.docs.put(GLOBAL, attempt.id, attempt);
    }
}
