/**
 * Remote servers launch Ralph over AutomationService.CreateAutomation `ralph` now. Many remote
 * fetch fakes still model the old `/api/ralph-launch(/capabilities)` wire;
 * this wraps such a fake so those calls reach it as the old REST calls
 * (and its answers come back in the RPC shape). Every other URL passes
 * through unchanged, so call-count and URL assertions on the inner fake
 * keep their old meaning.
 */

const START_RALPH = '/rpc/coc.v1.AutomationService/CreateAutomation';

/** A refused old-wire answer, as the Connect error CreateAutomation would send (same status). */
async function asConnectError(res: Response): Promise<Response> {
    const text = await res.text().catch(() => '');
    let message = `HTTP ${res.status}`;
    try { message = JSON.parse(text)?.error || message; } catch { /* not JSON */ }
    const code = res.status === 404 ? 'not_found' : res.status === 409 ? 'failed_precondition' : res.status < 500 ? 'invalid_argument' : 'internal';
    return new Response(JSON.stringify({ code, message }), { status: res.status });
}

export function asRalphRpcServer(inner: typeof fetch): typeof fetch {
    return (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (!url.endsWith(START_RALPH)) {return (inner as any)(input, init);}
        const base = url.slice(0, -START_RALPH.length);
        const req = JSON.parse(String(init?.body ?? '{}')).ralph ?? {};
        if (req.capabilities) {
            const res = await (inner as any)(`${base}/api/ralph-launch/capabilities`, { signal: init?.signal });
            if (!res.ok) {return asConnectError(res);}
            return new Response(JSON.stringify({ ralph: { capabilities: await res.json() } }), { status: 200 });
        }
        const l = req.launch ?? {};
        const ai = l.ai ?? {};
        const config = {
            ...(ai.model ? { model: ai.model } : {}),
            ...(ai.reasoningEffort ? { reasoningEffort: ai.reasoningEffort } : {}),
            ...(ai.effortTier ? { effortTier: ai.effortTier } : {}),
        };
        const body = {
            goalSpec: l.goalSpec, entryPoint: l.entryPoint, requestId: l.requestId, spawnedFromProcessId: l.spawnedFromChatId,
            workspaceId: l.repoId, folderPath: l.folderPath, workingDirectory: l.workingDirectory, worktree: l.worktree, title: l.title,
            ...(ai.provider ? { provider: ai.provider } : {}),
            ...(Object.keys(config).length > 0 ? { config } : {}),
            ...(ai.autoProviderRouting ? { autoProviderRouting: true } : {}),
        };
        const res = await (inner as any)(`${base}/api/ralph-launch`, { ...init, body: JSON.stringify(JSON.parse(JSON.stringify(body))) });
        if (!res.ok) {return asConnectError(res);}
        const text = await res.text();
        const out = text ? JSON.parse(text) : {};
        return new Response(JSON.stringify({ ralph: {
            chatId: out.processId, sessionId: out.sessionId,
            ...(out.phase ? { phase: out.phase } : {}), ...(out.workspaceId ? { repoId: out.workspaceId } : {}),
        } }), { status: res.status });
    }) as typeof fetch;
}
