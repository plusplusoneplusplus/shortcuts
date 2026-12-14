/**
 * Inline prompt completion over ChatService.CompletePrompt, aimed at the
 * server behind the `CocClient` the caller holds. Answers the REST-era
 * shape: `completion` is null when there is no suggestion.
 */

import { ChatService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export interface PromptCompletionRequest {
    prefix: string;
    workspaceId?: string;
    processId?: string;
    surface?: 'queue' | 'follow-up';
    mode?: 'hybrid' | 'ai' | 'history';
}

export interface PromptCompletionResponse {
    /** Best inline completion suffix to append after the typed prefix, or null. */
    completion: string | null;
    /** Whether the suggestion was AI-generated or came from history. */
    source?: 'ai' | 'history';
    /** Historical source used when `source` is `history`. */
    historySource?: 'initial' | 'follow-up';
}

export interface PromptSuggestionsApi {
    promptCompletion(input: string | PromptCompletionRequest): Promise<PromptCompletionResponse>;
}

export function promptSuggestionsApi(client: Pick<CocClient, 'options'>): PromptSuggestionsApi {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const rpc = createRpcClient(ChatService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
    return {
        async promptCompletion(input) {
            const req = typeof input === 'string' ? { prefix: input } : input;
            const res = await rpc.completePrompt({
                prefix: req.prefix,
                projectId: req.workspaceId ?? '',
                chatId: req.processId ?? '',
                surface: req.surface ?? '',
                mode: req.mode ?? '',
            });
            if (!res.completion) {return { completion: null };}
            return {
                completion: res.completion,
                ...(res.source ? { source: res.source as PromptCompletionResponse['source'] } : {}),
                ...(res.historySource ? { historySource: res.historySource as PromptCompletionResponse['historySource'] } : {}),
            };
        },
    };
}
