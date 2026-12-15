/**
 * A repo's LLM tools (EXTENSION_KIND_LLM_TOOL) and its tool policy (tools
 * turned off, tools that ask for approval) over ExtensionService, on the
 * server behind the `CocClient` the caller holds.
 */

import { create } from '@bufbuild/protobuf';
import {
    ExtensionKind, ExtensionSchema, ExtensionService, LlmToolPolicySchema,
    type ListExtensionsResponse,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

type ClientLike = Pick<CocClient, 'options'>;

/** Lists the repo's LLM tools with its tool policy. */
export function listLlmTools(client: ClientLike, repoId: string): Promise<ListExtensionsResponse> {
    return createRpcClient(ExtensionService, rpcTargetOf(client)).listExtensions({ kinds: [ExtensionKind.LLM_TOOL], repoId });
}

/** Replaces the named policy lists (`disabled`, `approvalRequired`); lists left out stay as they are. */
export async function updateLlmToolPolicy(
    client: ClientLike, repoId: string, policy: { disabled?: readonly string[]; approvalRequired?: readonly string[] },
): Promise<void> {
    const paths: string[] = [];
    if (policy.disabled) {paths.push('llm_tool_policy.disabled');}
    if (policy.approvalRequired) {paths.push('llm_tool_policy.approval_required');}
    await createRpcClient(ExtensionService, rpcTargetOf(client)).updateExtension({
        repoId,
        extension: create(ExtensionSchema, {
            kind: ExtensionKind.LLM_TOOL,
            llmToolPolicy: create(LlmToolPolicySchema, {
                disabled: [...(policy.disabled ?? [])],
                approvalRequired: [...(policy.approvalRequired ?? [])],
            }),
        }),
        updateMask: { paths },
    });
}

/** Whether the repo has the tool `name` and has not turned it off. */
export function isLlmToolOn(res: Pick<ListExtensionsResponse, 'extensions' | 'llmToolPolicy'>, name: string): boolean {
    return (res.extensions ?? []).some(tool => tool.name === name) && !(res.llmToolPolicy?.disabled ?? []).includes(name);
}
