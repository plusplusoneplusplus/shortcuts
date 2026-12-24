/**
 * The inline ghost-text autocomplete behind ChatService.CompletePrompt (used
 * by the new-chat dialog and follow-up composer): one best completion suffix
 * from deterministic history or opt-in AI generation grounded in
 * workspace-scoped user history.
 *
 * Suggestions are silently off (empty completion) unless the global
 * preference `promptAutocomplete.enabled` is explicitly true. Failures never
 * reach the caller: they answer an empty completion too.
 */

import { readGlobalPreferences } from '../preferences-handler';
import type { ISDKService } from '../../agents';
import { agentCatalogInServer } from '../../agents/server-agent-catalog';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { internalChannel, storeOwner, type PromptAutocompleteStatus } from '@plusplusoneplusplus/coc-native';
import {
    PromptAutocompleteService,
    type PromptAutocompleteMode,
    type PromptAutocompleteRequest,
    type PromptAutocompleteResponse,
    type PromptAutocompleteSurface,
} from './prompt-autocomplete-service';

/** Narrow interface for the prompt-completion store method. */
export interface PromptCompletionStore {
    getBestPromptCompletion(
        prefix: string,
        opts?: { minPrefixLen?: number },
    ): { completion: string; source: 'initial' | 'follow-up' } | null;
}

export interface PromptSuggestionOps {
    complete(request: { prefix: string; workspaceId?: string; processId?: string; surface?: string; mode?: string }): Promise<PromptAutocompleteResponse>;
    status?(): Promise<PromptAutocompleteStatus>;
}

const NONE: PromptAutocompleteResponse = { completion: null };

export function createPromptSuggestionOps(
    store: ProcessStore | PromptCompletionStore,
    dataDir?: string,
    aiService?: ISDKService,
): PromptSuggestionOps {
    const service = new PromptAutocompleteService({
        store: store as ProcessStore,
        dataDir,
        aiService,
        ...(agentCatalogInServer() && storeOwner('sqlite') === 'server' ? {
            serverStatus: async () => {
                const answer = await internalChannel().call<{ status: PromptAutocompleteStatus | null }>('prompt_completion', 'status');
                return answer.status ?? undefined;
            },
        } : {}),
    });

    // Pre-warm the autocomplete pipeline (spawn SDK client + warm AI session)
    // at startup so the first user keystroke doesn't pay the multi-second
    // cold-start cost. coc-server keeps its own when it starts the agents' tools.
    if (aiService && !agentCatalogInServer()) {
        void service.prewarm();
    }

    return {
        status: () => service.status(),
        async complete(request) {
            // No dataDir means no way to read the opt-in preference: stay off.
            if (!dataDir) {return NONE;}
            try {
                if (readGlobalPreferences(dataDir).promptAutocomplete?.enabled !== true) {return NONE;}
            } catch {
                // A bad preferences file shouldn't break autocomplete: treat it as off.
                return NONE;
            }
            if (!request.prefix) {return NONE;}
            const input: PromptAutocompleteRequest = {
                prefix: request.prefix,
                ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
                ...(request.processId ? { processId: request.processId } : {}),
                ...(parseSurface(request.surface) ? { surface: parseSurface(request.surface) } : {}),
                ...(parseMode(request.mode) ? { mode: parseMode(request.mode) } : {}),
            };
            try {
                return await service.getCompletion(input);
            } catch {
                return NONE;
            }
        },
    };
}

function parseSurface(value: string | undefined): PromptAutocompleteSurface | undefined {
    return value === 'queue' || value === 'follow-up' ? value : undefined;
}

function parseMode(value: string | undefined): PromptAutocompleteMode | undefined {
    return value === 'hybrid' || value === 'ai' || value === 'history' ? value : undefined;
}
