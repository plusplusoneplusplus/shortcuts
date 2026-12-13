/**
 * Link chips — pure model.
 *
 * Message links to another CoC chat or to a GitHub / Azure DevOps pull request
 * render as "chips": a small state icon before the link text and a hover card
 * (see {@link ./LinkChips}). This module recognizes those links and maps the
 * fetched chat / PR data to what the chip shows. No I/O.
 */
import { THREAD_STAGE_LABELS, threadStage, type ThreadResolution, type ThreadStage } from '../../features/projects-shell/projectsModel';

// ── Chat links ───────────────────────────────────────────────────────────────

export interface ChatLinkRef {
    kind: 'chat';
    processId: string;
    /** `#repos/{selectionId}/chats/{id}` links name the workspace (or remote clone) owning the chat. */
    selectionId?: string;
}

function decode(segment: string): string | null {
    try {
        const value = decodeURIComponent(segment);
        return value.trim() ? value : null;
    } catch {
        return null;
    }
}

/**
 * Recognizes a chat deep link: `#repos/{selectionId}/chats/{id}` (what the
 * server's `buildChatOpenLink` and the Projects look write) and the older
 * `#/process/{id}` / `#/processes/{id}` / `#/session/{id}` forms.
 */
export function parseChatLinkHref(href: string | null | undefined): ChatLinkRef | null {
    if (!href) {return null;}
    const hashAt = href.indexOf('#');
    if (hashAt < 0) {return null;}
    // Only same-page hash links (a bare `#…`, or this page's own URL plus a hash).
    if (hashAt > 0 && typeof window !== 'undefined') {
        const base = href.slice(0, hashAt);
        const here = window.location.href.split('#')[0];
        if (base !== here) {return null;}
    } else if (hashAt > 0) {
        return null;
    }
    const hash = href.slice(hashAt).split('?')[0];
    const repoMatch = /^#repos\/([^/]+)\/chats\/([^/]+)\/?$/.exec(hash);
    if (repoMatch) {
        const selectionId = decode(repoMatch[1]);
        const processId = decode(repoMatch[2]);
        if (!selectionId || !processId || processId === 'ralph') {return null;}
        return { kind: 'chat', processId, selectionId };
    }
    const legacy = /^#\/(?:process|processes|session)\/([^/]+)\/?$/.exec(hash);
    if (legacy) {
        const processId = decode(legacy[1]);
        return processId ? { kind: 'chat', processId } : null;
    }
    return null;
}

/** The parts of a chat the chip reads (a process detail, as `GET /processes/:id` returns it). */
export interface ChatChipProcess {
    status?: string;
    pendingAskUser?: readonly unknown[];
    startTime?: string;
    endTime?: string;
    lastEventAt?: string;
    metadata?: { threadResolution?: ThreadResolution; workspaceId?: string } | null;
}

export interface ChatChipInfo {
    stage: ThreadStage;
    label: string;
    activityAt?: string;
}

function stateOf(process: ChatChipProcess): 'working' | 'queued' | 'needs-you' | 'failed' | 'cancelled' | 'done' {
    if ((process.pendingAskUser?.length ?? 0) > 0) {return 'needs-you';}
    switch (process.status) {
        case 'running': case 'cancelling': return 'working';
        case 'queued': return 'queued';
        case 'failed': return 'failed';
        case 'cancelled': return 'cancelled';
        default: return 'done';
    }
}

/** A chat's stage, with the same rules as the Projects look's Threads tab. */
export function chatChipInfo(process: ChatChipProcess, pullRequestCount = 0): ChatChipInfo {
    const activityAt = process.lastEventAt ?? process.endTime ?? process.startTime;
    const resolution = process.metadata?.threadResolution;
    const stage = threadStage({
        state: stateOf(process),
        ...(activityAt ? { activityAt } : {}),
        ...(resolution ? { resolution } : {}),
        ...(pullRequestCount > 0 ? { pullRequests: Array.from({ length: pullRequestCount }, () => ({})) } : {}),
    });
    return { stage, label: THREAD_STAGE_LABELS[stage], ...(activityAt ? { activityAt } : {}) };
}

// ── Pull request links ───────────────────────────────────────────────────────

export interface PrLinkRef {
    kind: 'pr';
    provider: 'github' | 'azure-devops';
    number: number;
    url: string;
    /** GitHub owner. */
    owner?: string;
    /** Azure DevOps organization. */
    organization?: string;
    /** Azure DevOps project. */
    project?: string;
    repo: string;
}

const GITHUB_PR = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls?\/(\d+)(?:[/?#].*)?$/;
const ADO_DEV_AZURE_PR = /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/i;
const ADO_VSTS_PR = /^https:\/\/([A-Za-z0-9_-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/i;

/** Recognizes a GitHub or Azure DevOps pull request URL. */
export function parsePrLinkHref(href: string | null | undefined): PrLinkRef | null {
    if (!href) {return null;}
    const url = href.trim();
    const gh = GITHUB_PR.exec(url);
    if (gh) {
        return { kind: 'pr', provider: 'github', owner: gh[1], repo: gh[2].replace(/\.git$/, ''), number: Number(gh[3]), url };
    }
    const ado = ADO_DEV_AZURE_PR.exec(url) ?? ADO_VSTS_PR.exec(url);
    if (ado) {
        const [organization, project, repo] = [ado[1], ado[2], ado[3]].map(s => decode(s) ?? s);
        return { kind: 'pr', provider: 'azure-devops', organization, project, repo, number: Number(ado[4]), url };
    }
    return null;
}

/** `owner/repo #12`, or `project/repo #12` for Azure DevOps. */
export function prRepoLabel(pr: PrLinkRef): string {
    return `${pr.provider === 'github' ? pr.owner : pr.project}/${pr.repo} #${pr.number}`;
}

/** The text a bare (auto-linked) PR URL is shortened to: `repo #12`. */
export function prShortLabel(pr: PrLinkRef): string {
    return `${pr.repo} #${pr.number}`;
}

/** True when a link's text is just its own URL, so it can be shortened. */
export function isBareLink(text: string, href: string): boolean {
    const clean = (s: string) => s.trim().replace(/\/+$/, '');
    return clean(text) === clean(href);
}

/** Lower-cased `{host-kind, owner/org, project, repo}` key for a git remote, or null. */
function remoteRepoKey(remoteUrl: string): string | null {
    let s = remoteUrl.trim().replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
    // scp-like ssh: git@host:path
    const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(s);
    if (scp && !s.includes('://')) {s = `ssh://${scp[1]}/${scp[2]}`;}
    let url: URL;
    try { url = new URL(s); } catch { return null; }
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean).map(p => (decode(p) ?? p).toLowerCase());
    if (host === 'github.com' && parts.length >= 2) {return `github/${parts[0]}/${parts[1]}`;}
    if (host === 'dev.azure.com' && parts.length >= 4 && parts[2] === '_git') {return `ado/${parts[0]}/${parts[1]}/${parts[3]}`;}
    if (host === 'ssh.dev.azure.com' && parts[0] === 'v3' && parts.length >= 4) {return `ado/${parts[1]}/${parts[2]}/${parts[3]}`;}
    const vsts = /^([a-z0-9_-]+)\.visualstudio\.com$/.exec(host);
    if (vsts) {
        const rest = parts[0] === 'defaultcollection' ? parts.slice(1) : parts;
        if (rest.length >= 3 && rest[1] === '_git') {return `ado/${vsts[1]}/${rest[0]}/${rest[2]}`;}
    }
    const vstsSsh = /^vs-ssh\.visualstudio\.com$/.exec(host);
    if (vstsSsh && parts[0] === 'v3' && parts.length >= 4) {return `ado/${parts[1]}/${parts[2]}/${parts[3]}`;}
    return null;
}

function prRepoKey(pr: PrLinkRef): string {
    return pr.provider === 'github'
        ? `github/${pr.owner?.toLowerCase()}/${pr.repo.toLowerCase()}`
        : `ado/${pr.organization?.toLowerCase()}/${pr.project?.toLowerCase()}/${pr.repo.toLowerCase()}`;
}

/** True when a workspace's git remote is the repo the PR lives in. */
export function remoteMatchesPr(remoteUrl: string | null | undefined, pr: PrLinkRef): boolean {
    if (!remoteUrl) {return false;}
    return remoteRepoKey(remoteUrl) === prRepoKey(pr);
}

/** The chip's PR state, from the PR detail's `status`. */
export type PrChipState = 'open' | 'draft' | 'merged' | 'closed';

export function prChipState(status: string | undefined): PrChipState | null {
    switch (status) {
        case 'open': case 'active': return 'open';
        case 'draft': return 'draft';
        case 'merged': case 'completed': return 'merged';
        case 'closed': case 'abandoned': return 'closed';
        default: return null;
    }
}

export const PR_CHIP_STATE_LABELS: Record<PrChipState, string> = {
    open: 'Open',
    draft: 'Draft',
    merged: 'Merged',
    closed: 'Closed',
};
