/**
 * The server's built-in prompts (Admin > System Prompts) over
 * ExtensionService, aimed at the same server (and through the same fetch) as
 * the `CocClient` the caller holds. Answers in the REST-era shapes
 * (BuiltInPromptRecord), so the panel keeps its shapes.
 */

import { ExtensionService, createPromptsFacade, type PromptsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type { BuiltInPromptRecord, PromptsFacade as PromptsApi } from '@plusplusoneplusplus/coc-api';

export function promptsApi(client: Pick<CocClient, 'options'>): PromptsFacade {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createPromptsFacade(createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
}
