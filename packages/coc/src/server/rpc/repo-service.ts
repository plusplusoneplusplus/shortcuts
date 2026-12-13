import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { RepoService, codePointRange, codePointRangesOf } from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';

export interface RepoServiceDeps {
    /** This server's own REST base URL; every read goes through its repo routes. */
    getLocalBaseUrl: () => string;
}

interface TreeEntryJson { name: string; type: 'dir' | 'file'; size?: number; path: string }
const query = (params: Record<string, string | number | boolean | undefined>) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '' && value !== false) {q.set(key, String(value));}
    }
    const text = q.toString();
    return text ? `?${text}` : '';
};

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

export function createRepoService(deps: RepoServiceDeps): ServiceImpl<typeof RepoService> {
    const get = <T>(pathname: string) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname);
    const repo = (id: string) => `/api/repos/${encodeURIComponent(required(id, 'repo_id'))}`;

    return {
        async listFiles(req) {
            const result = await get<{ entries: TreeEntryJson[]; truncated?: boolean }>(`${repo(req.repoId)}/tree${query({ path: req.path || undefined })}`);
            return {
                entries: result.entries.map(e => ({ name: e.name, path: e.path, isDir: e.type === 'dir', size: BigInt(e.size ?? 0) })),
                truncated: result.truncated ?? false,
            };
        },

        async readFile(req) {
            const blob = await get<{ content: string; encoding: 'utf-8' | 'base64'; mimeType: string }>(`${repo(req.repoId)}/blob${query({ path: required(req.path, 'path') })}`);
            return { content: blob.content, binary: blob.encoding === 'base64', mimeType: blob.mimeType };
        },

        async findFiles(req) {
            const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
            const result = await get<{ results: Array<{ path: string; indices?: number[] }>; truncated?: boolean }>(
                `${repo(req.repoId)}/search${query({ q: req.query, limit })}`);
            return {
                files: result.results.map(r => ({ path: r.path, highlights: codePointRangesOf(r.path, r.indices ?? []) })),
                truncated: result.truncated ?? false,
            };
        },

        async searchText(req) {
            const limit = Math.min(req.limit > 0 ? req.limit : 200, 500);
            const result = await get<{ matches: Array<{ path: string; line: number; text: string; startColumn: number; endColumn: number }>; truncated?: boolean }>(
                `${repo(req.repoId)}/search/content${query({
                    q: required(req.query, 'query'), path: req.path || undefined, caseSensitive: req.caseSensitive,
                    wholeWord: req.wholeWord, regex: req.regex, limit,
                })}`);
            // The route returns one row per hit; a line with several hits becomes one match.
            const byLine = new Map<string, { path: string; line: number; text: string; highlights: Array<{ start: number; length: number }> }>();
            for (const m of result.matches) {
                const key = `${m.path}\n${m.line}`;
                const entry = byLine.get(key) ?? { path: m.path, line: m.line, text: m.text, highlights: [] };
                entry.highlights.push(codePointRange(m.text, m.startColumn, m.endColumn));
                byLine.set(key, entry);
            }
            return { matches: [...byLine.values()], truncated: result.truncated ?? false };
        },
    };
}

export function registerRepoService(router: ConnectRouter, deps: RepoServiceDeps): void {
    router.service(RepoService, createRepoService(deps));
}
