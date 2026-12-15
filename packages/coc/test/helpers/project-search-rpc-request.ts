/**
 * Runs a request written against the old project search routes
 * (`GET /api/repo-groups/:id/search` and `/search/content`) through
 * FileService on a project root on the same server (the project search
 * facade), and answers in that wire's shape: the HTTP status the route used
 * to send and its JSON body, including the old query-string checks (400) the
 * RPC's typed request can't express.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createCocClient, createCocTransport, createProjectSearchFacade } from '@plusplusoneplusplus/coc-api';

const NAMES = /^\/api\/repo-groups\/([^/]+)\/search$/;
const CONTENT = /^\/api\/repo-groups\/([^/]+)\/search\/content$/;
const MAX_CONTENT = 500;

type ContentOptions = {
    caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; includeUntracked?: boolean;
    fileScope?: 'tracked'; include?: string[]; exclude?: string[];
};

/** Whether a request names one of the old project search routes. */
export function isProjectSearchWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    return method.toUpperCase() === 'GET' && (NAMES.test(pathname) || CONTENT.test(pathname));
}

function parseGroupSearchControls(
    params: URLSearchParams,
    defaultLimit: number,
    maxLimit: number,
    flagNames: readonly string[],
): { query: string; limit: number; flags: Record<string, boolean> } | { error: string } {
    const queryValues = params.getAll('q');
    if (queryValues.length !== 1 || queryValues[0].length === 0) {
        return { error: 'Missing required query parameter: q' };
    }
    const limits = params.getAll('limit');
    if (limits.length > 1 || (limits.length === 1 && !/^-?\d+$/.test(limits[0]))) {
        return { error: 'Invalid query parameter: limit' };
    }
    const limit = limits.length === 0
        ? defaultLimit
        : Math.min(Math.max(Number(limits[0]), 1), maxLimit);
    const flags: Record<string, boolean> = {};
    for (const name of flagNames) {
        const values = params.getAll(name);
        if (values.length > 1 || (values.length === 1 && values[0] !== 'true' && values[0] !== 'false')) {
            return { error: `Invalid query parameter: ${name}` };
        }
        flags[name] = values[0] === 'true';
    }
    return { query: queryValues[0], limit, flags };
}

function parseGroupContentSearchQuery(params: URLSearchParams):
    | { query: string; limit: number; options: ContentOptions }
    | { error: string } {
    const controls = parseGroupSearchControls(
        params,
        MAX_CONTENT,
        MAX_CONTENT,
        ['caseSensitive', 'wholeWord', 'regex', 'includeUntracked'],
    );
    if ('error' in controls) return controls;
    const { query, limit, flags } = controls;

    const fileScopeValues = params.getAll('fileScope');
    if (fileScopeValues.length > 1 || (fileScopeValues.length === 1 && fileScopeValues[0] !== 'tracked')) {
        return { error: 'Invalid fileScope: expected "tracked"' };
    }

    const globs = (name: 'include' | 'exclude'): string[] | undefined => {
        const values = params.getAll(name)
            .flatMap(value => value.split(','))
            .map(value => value.trim())
            .filter(value => value.length > 0);
        return values.length > 0 ? values : undefined;
    };

    return {
        query,
        limit,
        options: {
            caseSensitive: flags.caseSensitive,
            wholeWord: flags.wholeWord,
            regex: flags.regex,
            includeUntracked: flags.includeUntracked,
            ...(fileScopeValues.length === 1 ? { fileScope: 'tracked' as const } : {}),
            ...(globs('include') ? { include: globs('include') } : {}),
            ...(globs('exclude') ? { exclude: globs('exclude') } : {}),
        },
    };
}

const STATUS: Partial<Record<Code, number>> = { [Code.InvalidArgument]: 400, [Code.NotFound]: 404 };

export async function projectSearchRequest(url: string, options: { signal?: AbortSignal } = {}): Promise<{ status: number; body: string }> {
    const parsed = new URL(url);
    const search = createProjectSearchFacade(createCocClient(FileService, createCocTransport({ baseUrl: parsed.origin })));
    const reply = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    try {
        const content = CONTENT.exec(parsed.pathname);
        if (content) {
            const q = parseGroupContentSearchQuery(parsed.searchParams);
            if ('error' in q) {return reply(400, { error: q.error });}
            return reply(200, await search.searchContent(decodeURIComponent(content[1]), q.query, { ...q.options, limit: q.limit, signal: options.signal }));
        }
        const id = decodeURIComponent(NAMES.exec(parsed.pathname)![1]);
        const q = parseGroupSearchControls(parsed.searchParams, 50, 200, ['showIgnored']);
        if ('error' in q) {return reply(400, { error: q.error });}
        return reply(200, await search.searchFiles(id, q.query, { limit: q.limit, showIgnored: q.flags.showIgnored, signal: options.signal }));
    } catch (err) {
        const e = ConnectError.from(err);
        return reply(STATUS[e.code] ?? 500, { error: e.rawMessage });
    }
}
