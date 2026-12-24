/** What `coc-server` asks while it runs Kusto queries (`rust/server/src/kusto`). An answer never holds a token. */
import { llmToolApprovalConstants } from '@plusplusoneplusplus/coc-native';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { CanvasMutationService } from '../canvas/canvas-mutation-service';
import type { FrontRegistration } from '../front-events';
import { readApprovalRequiredLlmTools, readEffectiveDisabledLlmTools } from '../preferences-handler';

/** The tool a Kusto canvas runs with; its chat's rules for it hold for the canvas too. */
const QUERY_TOOL = 'execute_kusto_query';

export interface KustoFrontDeps {
    dataDir: string;
    config: () => Pick<ResolvedCLIConfig, 'kusto'>;
    canvases: Pick<CanvasMutationService, 'kustoOwnerRefusal'>;
}

export function kustoFrontRegistration({ dataDir, config, canvases }: KustoFrontDeps): FrontRegistration {
    const settings = () => {
        const { enabled, azureCli } = config().kusto;
        return { enabled: enabled === true, azureCli };
    };
    /** Nobody is there to approve a call, as in any unattended script. */
    const denied = (repoId: string) => {
        if (readEffectiveDisabledLlmTools(dataDir, repoId).includes(QUERY_TOOL)) {return `The ${QUERY_TOOL} tool is turned off for this repo.`;}
        return readApprovalRequiredLlmTools(dataDir, repoId).includes(QUERY_TOOL)
            ? llmToolApprovalConstants().LLM_TOOL_UNATTENDED_DENIED_MESSAGE : undefined;
    };
    return {
        queries: {
            /** Whether Kusto is on, and the Azure CLI account that reads it. */
            'kusto-settings': async () => settings(),
            /** The same, and whether a canvas of this chat may run. */
            'kusto-run': async ({ repoId, chatId }) => typeof repoId !== 'string' ? undefined : {
                ...settings(),
                refused: await canvases.kustoOwnerRefusal({ workspaceId: repoId, processId: typeof chatId === 'string' && chatId ? chatId : undefined }),
                denied: denied(repoId),
            },
        },
    };
}
