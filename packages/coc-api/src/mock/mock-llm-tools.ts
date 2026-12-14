/**
 * Mock LLM tools for the mock server's ExtensionService
 * (EXTENSION_KIND_LLM_TOOL): per-repo tool lists, like the real server.
 */
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSchema, LlmToolPolicySchema, LlmToolSchema,
    type Extension, type ListExtensionsRequest, type ListExtensionsResponseSchema, type UpdateExtensionRequest, type UpdateExtensionResponseSchema,
} from '../gen/coc/v1/extension_pb';

export const isLlmToolId = (id: string) => id.startsWith('tool:');

interface MockTool { name: string; label: string; description: string; enabledByDefault: boolean; gateable: boolean; approvalByDefault?: boolean }

export function defaultMockLlmTools(): MockTool[] {
    return [
        { name: 'ask_user', label: 'Ask User', description: 'Ask the user a question.', enabledByDefault: true, gateable: false },
        { name: 'web_fetch', label: 'Web Fetch', description: 'Fetch a web page.', enabledByDefault: true, gateable: true },
        { name: 'browser_control', label: 'Browser Control', description: 'Drive the built-in browser.', enabledByDefault: false, gateable: true, approvalByDefault: true },
    ];
}

export interface MockLlmToolExtensions {
    list(req: ListExtensionsRequest): MessageInitShape<typeof ListExtensionsResponseSchema>;
    get(repoId: string, id: string): Extension;
    update(req: UpdateExtensionRequest): MessageInitShape<typeof UpdateExtensionResponseSchema>;
}

export function createMockLlmTools(tools: MockTool[] = defaultMockLlmTools()): MockLlmToolExtensions {
    const repos = new Map<string, { disabled?: string[]; approval?: string[] }>();
    const repoOf = (repoId: string) => {
        if (!repoId) {throw new ConnectError('repo_id is required for LLM tools', Code.InvalidArgument);}
        return repos.get(repoId) ?? {};
    };
    const disabledIn = (repoId: string) => repoOf(repoId).disabled ?? tools.filter(t => !t.enabledByDefault).map(t => t.name);
    const approvalIn = (repoId: string) => repoOf(repoId).approval ?? tools.filter(t => t.approvalByDefault).map(t => t.name);
    const toExtension = (t: MockTool, repoId: string) => create(ExtensionSchema, {
        id: `tool:${t.name}`, kind: ExtensionKind.LLM_TOOL, name: t.name, description: t.description, installed: true, supported: true,
        enabled: !disabledIn(repoId).includes(t.name),
        llmTool: create(LlmToolSchema, {
            label: t.label, enabledByDefault: t.enabledByDefault, params: [], paramsKnown: false,
            approvalGateable: t.gateable, approvalRequired: approvalIn(repoId).includes(t.name),
        }),
    });
    return {
        list: (req) => ({
            extensions: tools.map(t => toExtension(t, req.repoId)),
            autoUpdate: false,
            llmToolPolicy: create(LlmToolPolicySchema, { disabled: disabledIn(req.repoId), approvalRequired: approvalIn(req.repoId) }),
            conversationRetrievalAvailable: true,
        }),
        get(repoId, id) {
            const t = tools.find(x => `tool:${x.name}` === id);
            if (!t) {throw new ConnectError(`LLM tool '${id.slice('tool:'.length)}' not found`, Code.NotFound);}
            return toExtension(t, repoId);
        },
        update(req) {
            const paths = req.updateMask?.paths ?? [];
            const x = req.extension;
            if (x?.id) {throw new ConnectError('LLM tools change as lists: send an empty id with kind LLM_TOOL', Code.InvalidArgument);}
            const bad = paths.find(p => p !== 'llm_tool_policy.disabled' && p !== 'llm_tool_policy.approval_required');
            if (!paths.length || bad) {throw new ConnectError(`cannot update ${bad ?? 'nothing'} of LLM tools`, Code.InvalidArgument);}
            const current = repoOf(req.repoId);
            const next = { ...current };
            if (paths.includes('llm_tool_policy.disabled')) {next.disabled = [...(x?.llmToolPolicy?.disabled ?? [])];}
            if (paths.includes('llm_tool_policy.approval_required')) {next.approval = [...(x?.llmToolPolicy?.approvalRequired ?? [])];}
            repos.set(req.repoId, next);
            return {};
        },
    };
}
