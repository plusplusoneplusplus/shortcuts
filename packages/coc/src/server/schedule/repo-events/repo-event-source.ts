/**
 * Reads the newest page of a workspace's PRs, issues, releases or workflow
 * runs from its GitHub or Azure DevOps origin. coc-native decides the request
 * and reads the answer (`schedule-rules.ts`); this sends it.
 *
 * GitHub gets a conditional request: an unchanged list comes back as 304,
 * which does not count against the rate limit, so polling a quiet repo every
 * minute is nearly free.
 */

import type { RepoEventKind } from '@plusplusoneplusplus/coc-shared/coc';
import {
    parseRepoEventPage, repoEventListRequest, type RepoEventPage, type RepoEventSource,
} from '@plusplusoneplusplus/coc-native';

export interface ListOptions {
    token: string;
    etag?: string;
    fetch?: typeof fetch;
    now?: () => number;
}

export async function readRepoEventPage(source: RepoEventSource, kind: RepoEventKind, options: ListOptions): Promise<RepoEventPage> {
    const { url, headers } = repoEventListRequest(source, kind, options.etag);
    const now = options.now ?? Date.now;
    let response: Response;
    try {
        response = await (options.fetch ?? fetch)(url, {
            headers: { Authorization: `Bearer ${options.token}`, ...headers },
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
        });
    } catch {
        return parseRepoEventPage(source, kind, undefined, now());
    }
    // A body cut off while reading is answered like one that is not JSON.
    const body = response.ok ? await response.text().catch(() => undefined) : undefined;
    return parseRepoEventPage(
        source, kind, { status: response.status, headers: Object.fromEntries(response.headers), body }, now());
}
