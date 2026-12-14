/**
 * Per-repo LLM tool settings (which built-in tools are off, which need
 * approval) over ExtensionService (EXTENSION_KIND_LLM_TOOL), aimed at the
 * same server (and through the same fetch) as the `CocClient` the caller
 * holds. Answers in the REST-era shapes, so callers keep their shapes.
 */

import { ExtensionService, createLlmToolsFacade, type LlmToolsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type {
    LlmToolsConfigRecord as LlmToolsConfig,
    LlmToolsConfigUpdateRecord as LlmToolsConfigUpdate,
    LlmToolRecord as LlmToolMeta,
    LlmToolParamRecord as LlmToolParam,
    LlmToolsFacade as LlmToolsApi,
} from '@plusplusoneplusplus/coc-api';

export function llmToolsApi(client: Pick<CocClient, 'options'>): LlmToolsFacade {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createLlmToolsFacade(createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
}
