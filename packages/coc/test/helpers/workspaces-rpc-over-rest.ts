/**
 * Wraps a fetch fake written for the old `GET /api/workspaces` list so it
 * also answers ProjectService.ListRepos `all` (what peers are read with now):
 * the RPC request is sent to the fake as the old GET, and the rows come back
 * as `{ repos }` (isGitRepo defaults to true, copyPath to rootPath). Other
 * requests pass through unchanged.
 */

const LIST_REPOS = '/rpc/coc.v1.ProjectService/ListRepos';

export function listReposOverRest<F extends (url: any, init?: any) => Promise<Response>>(fetchImpl: F): F {
    return (async (url: string | URL, init?: RequestInit) => {
        const href = String(url);
        const body = typeof init?.body === 'string' ? init.body : '';
        if (!href.endsWith(LIST_REPOS) || !/"all"\s*:\s*true/.test(body)) {return fetchImpl(url, init);}
        const legacy = href.slice(0, -LIST_REPOS.length) + '/api/workspaces';
        const res = await fetchImpl(legacy, init?.signal ? { signal: init.signal } : undefined);
        if (!res.ok) {return res;}
        const json = await res.json() as { workspaces?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
        const rows = Array.isArray(json) ? json : json.workspaces ?? [];
        // A fake row that leaves isGitRepo out meant "not known to be non-Git"; the RPC always says.
        return Response.json({ repos: rows.map(r => ({ ...r, isGitRepo: r.isGitRepo ?? true, copyPath: r.copyPath ?? r.rootPath ?? '' })) });
    }) as F;
}
