/**
 * Reads the newest page of an Azure DevOps repo's pull requests and
 * normalizes each one to a RepoItem, in GitHub's vocabulary: `active` is
 * open, `completed` is closed and merged, `abandoned` is closed.
 *
 * The list has no "last updated" field, so items carry no `updatedAt`;
 * coc-native's `diffRepoItems` dates a change by when a poll first sees it.
 */

import type { RepoItem } from '@plusplusoneplusplus/coc-native';
import {
    MAX_BODY_CHARS,
    MAX_TITLE_CHARS,
    rateLimitRetryAt,
    RepoEventRateLimitError,
    RepoEventSourceError,
    str,
    type ListOptions,
    type ListPageResult,
} from './repo-event-source';

export interface AdoRepoRef {
    /** `https://dev.azure.com/<org>` or `https://<org>.visualstudio.com`. */
    orgUrl: string;
    project: string;
    repo: string;
}

/** Newest PRs read per poll (the list is ordered newest first). */
const PAGE_SIZE = 100;

export async function fetchAdoPullRequests(ref: AdoRepoRef, options: ListOptions): Promise<ListPageResult> {
    const base = ref.orgUrl.replace(/\/+$/, '');
    const repoPath = `${encodeURIComponent(ref.project)}/_apis/git/repositories/${encodeURIComponent(ref.repo)}`;
    const url = `${base}/${repoPath}/pullrequests?searchCriteria.status=all&$top=${PAGE_SIZE}&api-version=7.1`;

    let response: Response;
    try {
        response = await (options.fetch ?? fetch)(url, {
            headers: {
                Authorization: `Bearer ${options.token}`,
                Accept: 'application/json',
                'User-Agent': 'coc-repo-events',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
        });
    } catch {
        throw new RepoEventSourceError('Azure DevOps request failed or timed out');
    }

    const now = (options.now ?? Date.now)();
    if (response.status === 429) {
        throw new RepoEventRateLimitError(rateLimitRetryAt(response.headers, now), 'Azure DevOps');
    }
    if (!response.ok) {
        const hint = response.status === 401 || response.status === 203
            ? ' (sign in to Azure DevOps on this server)'
            : response.status === 404 ? ' (repo not found, or this account cannot read it)' : '';
        throw new RepoEventSourceError(`Azure DevOps returned HTTP ${response.status}${hint}`, response.status);
    }

    let json: unknown;
    try {
        json = await response.json();
    } catch {
        throw new RepoEventSourceError('Azure DevOps returned invalid JSON');
    }
    const list = (json as { value?: unknown })?.value;
    if (!Array.isArray(list)) throw new RepoEventSourceError('Azure DevOps returned an unexpected response');
    const webBase = `${base}/${encodeURIComponent(ref.project)}/_git/${encodeURIComponent(ref.repo)}/pullrequest/`;
    const items = list
        .map(raw => toRepoItem(raw as AdoRaw, webBase))
        .filter((item): item is RepoItem => item !== undefined);
    return { status: 'ok', items };
}

interface AdoRaw {
    pullRequestId?: unknown;
    status?: unknown;
    creationDate?: unknown;
    title?: unknown;
    description?: unknown;
    isDraft?: unknown;
    createdBy?: { uniqueName?: unknown; displayName?: unknown };
    sourceRefName?: unknown;
    targetRefName?: unknown;
    lastMergeSourceCommit?: { commitId?: unknown };
    labels?: Array<{ name?: unknown; active?: unknown }>;
}

function branch(ref: unknown): string | undefined {
    return str(ref)?.replace(/^refs\/heads\//, '');
}

function toRepoItem(raw: AdoRaw, webBase: string): RepoItem | undefined {
    if (!raw || typeof raw !== 'object' || typeof raw.pullRequestId !== 'number') return undefined;
    const createdAt = str(raw.creationDate);
    if (!createdAt) return undefined;
    return {
        id: raw.pullRequestId,
        url: webBase + raw.pullRequestId,
        createdAt,
        state: raw.status === 'active' ? 'open' : 'closed',
        merged: raw.status === 'completed',
        draft: raw.isDraft === true,
        author: str(raw.createdBy?.uniqueName) ?? str(raw.createdBy?.displayName),
        title: str(raw.title, MAX_TITLE_CHARS),
        body: str(raw.description, MAX_BODY_CHARS),
        labels: (raw.labels ?? [])
            .filter(l => l?.active !== false)
            .map(l => str(l?.name))
            .filter((l): l is string => !!l),
        base: branch(raw.targetRefName),
        head: branch(raw.sourceRefName),
        headSha: str(raw.lastMergeSourceCommit?.commitId),
    };
}
