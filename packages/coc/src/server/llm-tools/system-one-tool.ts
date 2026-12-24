/**
 * `system_one`: fast, cheap yes/no, choice, or score judgments, native in
 * coc-native's `llm_tools/system_one.rs`. This file binds it to the chat's
 * tool calls and to the shared {@link DecisionService} on the Copilot
 * backend, whatever the chat provider.
 *
 * Gated by the `LLMToolSystemOne.enabled` admin flag at the addon level.
 */

import type { Tool } from '../../agents';
import type { DecisionQuestion } from '@plusplusoneplusplus/coc-shared/coc';
import { getServerLogger } from '../logging/server-logger';
import { DecisionBackendError } from '../decisions/decision-backend';
import type { DecisionService } from '../decisions/decision-service';
import type { LedgerScope, ToolCallLedger } from '@plusplusoneplusplus/coc-native';
import { nativeTool } from './native-tool';

export interface SystemOneToolDeps {
    service: Pick<DecisionService, 'evaluate'>;
    workspaceId: string;
    workingDirectory: string;
    /** Ledger bound to the calling process — refs never reach other processes. */
    getLedger: () => ToolCallLedger;
}

export type SystemOneSource =
    | { tool: string; nth?: number; turn?: LedgerScope }
    | { last: number }
    | { file: string; lines?: string }
    | { text: string };

export interface SystemOneArgs {
    sources?: SystemOneSource[];
    questions?: Record<string, DecisionQuestion>;
}

export function createSystemOneTool({ service, workspaceId, workingDirectory, getLedger }: SystemOneToolDeps): { tool: Tool<SystemOneArgs> } {
    const tool = nativeTool<SystemOneArgs>('system_one', {
        served: true,
        context: invocation => ({ workingDirectory, toolCallId: invocation?.toolCallId }),
        invocationHost: invocation => ({
            'ledger.list': (query: Parameters<ToolCallLedger['list']>[0]) => getLedger().list(query),
            'decisions.evaluate': async (state: string, questions: SystemOneArgs['questions']) => {
                try {
                    const response = await service.evaluate({ backend: 'copilot', state, questions }, { workspaceId, workingDirectory, signal: invocation?.signal });
                    if (response.usage) getServerLogger().info({ workspaceId, tool: 'system_one', usage: response.usage }, 'system_one usage');
                    return response;
                } catch (error) {
                    if (!(error instanceof DecisionBackendError)) throw error;
                    return { refused: { code: error.code, message: error.message, details: error.details } };
                }
            },
        }),
    });
    return { tool };
}
