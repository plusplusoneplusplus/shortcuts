/**
 * Per-repo LLM tool settings over ExtensionService (EXTENSION_KIND_LLM_TOOL),
 * for specs that read or seed them straight on the server.
 */

const SERVICE = '/rpc/coc.v1.ExtensionService/';
const KIND = 'EXTENSION_KIND_LLM_TOOL';

/** The repo's tool names and its disabled list. */
export async function getLlmTools(serverUrl: string, workspaceId: string): Promise<{ tools: string[]; disabledLlmTools: string[] }> {
    const res = await fetch(`${serverUrl}${SERVICE}ListExtensions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kinds: [KIND], repoId: workspaceId }),
    });
    if (!res.ok) {throw new Error(`ListExtensions ${res.status}: ${await res.text()}`);}
    const body = await res.json() as { extensions?: Array<{ name: string }>; llmToolPolicy?: { disabled?: string[] } };
    return { tools: (body.extensions ?? []).map(e => e.name), disabledLlmTools: body.llmToolPolicy?.disabled ?? [] };
}

/** Sets which tools need approval in the repo; answers the HTTP status. */
export async function setLlmToolApprovals(serverUrl: string, workspaceId: string, approvalRequired: string[]): Promise<number> {
    const res = await fetch(`${serverUrl}${SERVICE}UpdateExtension`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            repoId: workspaceId,
            updateMask: 'llmToolPolicy.approvalRequired',
            extension: { kind: KIND, llmToolPolicy: { approvalRequired } },
        }),
    });
    return res.status;
}
