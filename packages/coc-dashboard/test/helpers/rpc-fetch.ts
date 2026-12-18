/**
 * A fake `fetch` that answers Connect RPC calls (JSON wire) from handlers
 * keyed by `Service/Method` (`ExtensionService/ListExtensions`). A handler
 * gets the request's JSON and returns the response's JSON (proto JSON: enum
 * names, int64 as strings); a thrown error answers as a Connect error. Calls
 * with no handler answer 404, or go to `fallback` when one is given.
 *
 * Hand it to a fake client as `options.fetch`, or stub the global fetch with it.
 */

type Json = any;
export type RpcHandler = (request: Json, url: string) => Json | Promise<Json>;
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body ?? {}), { status, headers: { 'content-type': 'application/json' } });

const HTTP_STATUS: Record<string, number> = {
    invalid_argument: 400, unauthenticated: 401, permission_denied: 403, not_found: 404, already_exists: 409,
    failed_precondition: 400, unavailable: 503, internal: 500,
};

/** An error a handler throws to answer with a Connect error code (`not_found`, `already_exists`, ...). */
export function rpcError(code: string, message = code): Error {
    return Object.assign(new Error(message), { rpcCode: code });
}

export function rpcRequestBody(init?: RequestInit): Json {
    const raw = init?.body;
    if (!raw) {return {};}
    return JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
}

export function rpcFetch(handlers: Record<string, RpcHandler>, fallback?: FetchLike): FetchLike & { calls: { method: string; url: string; body: Json }[] } {
    const calls: { method: string; url: string; body: Json }[] = [];
    const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input instanceof Request ? input.url : input);
        const match = /\/rpc\/coc\.v1\.([A-Za-z]+\/[A-Za-z]+)$/.exec(url);
        const handler = match ? handlers[match[1]] : undefined;
        if (!match || !handler) {
            return fallback ? fallback(url, init) : json({ code: 'not_found', message: `no fake for ${url}` }, 404);
        }
        const body = rpcRequestBody(init);
        calls.push({ method: match[1], url, body });
        try {
            return json(await handler(body, url));
        } catch (error) {
            const code = (error as { rpcCode?: string }).rpcCode ?? 'internal';
            return json({ code, message: error instanceof Error ? error.message : String(error) }, HTTP_STATUS[code] ?? 500);
        }
    };
    return Object.assign(fn as FetchLike, { calls });
}

/**
 * Client `options` whose fetch answers ExtensionService's LLM tool calls:
 * `list(repoId)` gives the ListExtensions answer (proto JSON: `extensions`,
 * `llmToolPolicy`, `conversationRetrievalAvailable`), `update(repoId, lists)`
 * sees UpdateExtension as the policy lists its field mask names (`disabled`,
 * `approvalRequired`). A skill list (ListExtensions of EXTENSION_KIND_SKILL)
 * answers empty. Other calls go to the global fetch.
 */
export function llmToolsOptions(
    list: (repoId: string) => unknown,
    update?: (repoId: string, lists: { disabled?: string[]; approvalRequired?: string[] }) => unknown,
) {
    return {
        baseUrl: '', apiBasePath: '/api',
        fetch: rpcFetch({
            'ExtensionService/ListExtensions': req => ((req.kinds ?? []).includes('EXTENSION_KIND_SKILL') ? {} : list(req.repoId)),
            ...(update ? { 'ExtensionService/UpdateExtension': (req: Json) => {
                const policy = req.extension?.llmToolPolicy ?? {};
                const lists: { disabled?: string[]; approvalRequired?: string[] } = {};
                for (const path of String(req.updateMask ?? '').split(',').filter(Boolean)) {
                    const key = path.replace(/^llmToolPolicy\./, '') as 'disabled' | 'approvalRequired';
                    lists[key] = policy[key] ?? [];
                }
                return update(req.repoId, lists);
            } } : {}),
        }, (url, init) => globalThis.fetch(url, init)),
    };
}
