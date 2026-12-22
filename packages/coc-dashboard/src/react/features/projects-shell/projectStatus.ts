/**
 * A project's status at a glance: threads working now, threads that need the user, when anything last happened, and
 * how many repos it holds. Built only from data the shell already reads: each project's live chat feed (the one
 * behind the sidebar's "Running" mark, local and remote) and the Inbox's sandbox threads (local projects).
 */

import type { RepoGroupChatFeedModel, RepoGroupChatRow } from '../../repos/repoGroupChatFeed';
import type { InboxItem, InboxReadState } from './InboxView';
import { threadState, timeAgo, type ProcessSummaryLike, type ShellProject } from './projectsModel';
import { tr } from '../../../i18n';

export interface ProjectStatus {
    working: number;
    needsYou: number;
    queued: number;
    /** ISO time of the newest activity seen; absent when nothing is known. */
    lastActivityAt?: string;
    /** Member repos; absent when unknown. */
    repoCount?: number;
}

function rowActivity(row: RepoGroupChatRow): string | undefined {
    const item = row.item ?? {};
    const raw = item.lastActivityAt ?? item.activityAt ?? item.completedAt ?? item.endTime ?? item.startedAt ?? item.startTime ?? item.createdAt;
    if (raw === undefined || raw === null) {return undefined;}
    const t = typeof raw === 'number' ? raw : Date.parse(String(raw));
    return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

function newer(a: string | undefined, b: string | undefined): string | undefined {
    if (!a) {return b;}
    if (!b) {return a;}
    return Date.parse(b) > Date.parse(a) ? b : a;
}

/** Status from a project's chat feed (first page: every running and queued chat, the newest finished one). */
export function feedProjectStatus(model: RepoGroupChatFeedModel): ProjectStatus {
    let working = 0;
    let needsYou = 0;
    let lastActivityAt: string | undefined;
    for (const row of model.running) {
        const state = threadState({ ...(row.item as ProcessSummaryLike), status: 'running' });
        // A finished reply whose background work still runs is not active work.
        if (state === 'needs-you') {needsYou++;} else if (state !== 'residual') {working++;}
        lastActivityAt = newer(lastActivityAt, rowActivity(row));
    }
    for (const row of [...model.queued, ...model.history]) {lastActivityAt = newer(lastActivityAt, rowActivity(row));}
    const members = model.sources.filter(source => source.role === 'member' && !source.stale).length;
    return { working, needsYou, queued: model.queued.length, ...(lastActivityAt ? { lastActivityAt } : {}), repoCount: members };
}

/** Each project's status: its feed status plus its sandbox threads from the Inbox. */
export function mergeProjectStatuses(
    feeds: ReadonlyMap<string, ProjectStatus>,
    inbox: readonly InboxItem[],
    /** Newest sandbox thread activity per project, finished and resolved threads included. */
    sandboxActivity?: ReadonlyMap<string, string>,
): Map<string, ProjectStatus> {
    const out = new Map<string, ProjectStatus>();
    for (const [id, status] of feeds) {out.set(id, { ...status });}
    for (const item of inbox) {
        if (!item.sandbox) {continue;}
        const id = item.sandbox.project.selectionId;
        const status = out.get(id) ?? { working: 0, needsYou: 0, queued: 0 };
        if (item.state === 'needs-you') {status.needsYou++;}
        else if (item.state === 'working') {status.working++;}
        else if (item.state === 'queued') {status.queued++;}
        const at = newer(status.lastActivityAt, item.activityAt);
        if (at) {status.lastActivityAt = at;}
        out.set(id, status);
    }
    for (const [id, at] of sandboxActivity ?? []) {
        const status = out.get(id);
        const next = newer(status?.lastActivityAt, at);
        if (status && next) {status.lastActivityAt = next;}
        else if (next) {out.set(id, { working: 0, needsYou: 0, queued: 0, lastActivityAt: next });}
    }
    return out;
}

/** The pieces of a card's status line, in order; empty when nothing is known. */
export function projectStatusParts(status: ProjectStatus | undefined, now = Date.now()): { key: 'working' | 'needs-you' | 'activity'; text: string }[] {
    if (!status) {return [];}
    const parts: { key: 'working' | 'needs-you' | 'activity'; text: string }[] = [];
    if (status.working > 0) {parts.push({ key: 'working', text: tr('projects.workingWorking', { working: status.working }) });}
    if (status.needsYou > 0) {parts.push({ key: 'needs-you', text: tr('projects.countNeedYou', { count: status.needsYou }) });}
    const ago = timeAgo(status.lastActivityAt, now);
    if (ago) {parts.push({ key: 'activity', text: ago === 'now' ? tr('projects.activeNow') : tr('projects.activeAgoAgo', { ago }) });}
    return parts;
}

export function repoCountLabel(count: number | undefined): string | null {
    if (count === undefined) {return null;}
    return tr('projects.countRepos', { count });
}

/** Projects whose sandbox threads this computer's Inbox lists: its own projects. Remote ones list theirs on their server. */
export function inboxProjects(projects: readonly ShellProject[]): ShellProject[] {
    return projects.filter(p => !p.baseUrl && p.kind === 'group');
}

/** Identifies the projects whose sandbox listings a read covers. */
export function inboxProjectsKey(projects: readonly ShellProject[]): string {
    return inboxProjects(projects).map(project => `${project.selectionId}\u0000${project.name}`).join('\u0001');
}

/** True once a read that covered exactly the listed projects has ended (or failed), so their activity times will not change again. */
export function inboxReadSettled(read: InboxReadState | undefined, projects: readonly ShellProject[], projectsLoading: boolean): boolean {
    return !projectsLoading && read !== undefined && read.status !== 'loading' && read.covered === inboxProjectsKey(projects);
}
