import type {
    ISDKService,
    SDKInvocationResult,
} from '../../agents';
import type {
    ProcessStore,
    PromptAutocompleteContext,
} from '@plusplusoneplusplus/forge';
import {
    promptAutocompleteSettings,
    promptCompletionPrompt,
    readPromptCompletion,
    type PromptAutocompleteSettings,
} from '@plusplusoneplusplus/coc-native';
import { denyAllPermissions } from '../../agents';
import { readGlobalPreferences, type GlobalPreferences } from '../preferences-handler';

export type PromptAutocompleteSurface = 'queue' | 'follow-up';
export type PromptAutocompleteMode = 'hybrid' | 'ai' | 'history';

export interface PromptAutocompleteRequest {
    prefix: string;
    workspaceId?: string;
    processId?: string;
    surface?: PromptAutocompleteSurface;
    mode?: PromptAutocompleteMode;
}

export interface PromptAutocompleteResponse {
    completion: string | null;
    source?: 'ai' | 'history';
    historySource?: 'initial' | 'follow-up';
}

/** ISDKService extended with an optional warm-up hook provided by concrete implementations. */
type AutocompleteAiService = ISDKService & { createClient?: () => Promise<unknown> };

export interface PromptAutocompleteServiceOptions {
    store: ProcessStore;
    dataDir?: string;
    aiService?: AutocompleteAiService;
    model?: string;
}

interface CacheEntry {
    expiresAt: number;
    response: PromptAutocompleteResponse;
}

const MIN_PREFIX_LEN = 3;
const MAX_PREFIX_LEN = 500;
const POSITIVE_CACHE_TTL_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 8_000;

export class PromptAutocompleteService {
    private readonly cache = new Map<string, CacheEntry>();
    private warmClientPromise: Promise<unknown> | null = null;

    constructor(private readonly options: PromptAutocompleteServiceOptions) {}

    /**
     * Lazily creates and caches a long-lived CopilotClient for autocomplete
     * requests. Reusing the client across calls avoids the multi-second
     * per-request cost of spawning a fresh CLI subprocess.
     *
     * Public so callers can pre-warm at server startup.
     */
    async getOrCreateWarmClient(): Promise<unknown | null> {
        const ai = this.options.aiService;
        if (!ai?.createClient) return null;
        if (!this.warmClientPromise) {
            this.warmClientPromise = ai.createClient().catch((err) => {
                this.warmClientPromise = null;
                throw err;
            });
        }
        try {
            return await this.warmClientPromise;
        } catch {
            return null;
        }
    }

    /**
     * Pre-warm the autocomplete pipeline by spawning the SDK client and
     * issuing a tiny real inference call. This pays the cold-start cost
     * (subprocess spawn + connection setup + model handshake) at server
     * startup so that the first user keystroke gets a fast response.
     */
    async prewarm(): Promise<void> {
        // Autocomplete is off unless the user turned it on; don't hold a
        // Copilot process for the server's lifetime when it would never answer.
        const prefs = this.readPreferences();
        if (prefs.promptAutocomplete?.enabled !== true) return;
        const aiConfig = resolveAiConfig(prefs, 'hybrid');
        if (!aiConfig.enabled) return;
        const warmClient = await this.getOrCreateWarmClient();
        if (!warmClient || !this.options.aiService) return;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30_000);
        try {
            await this.options.aiService.sendMessage({
                prompt: 'Reply with JSON only: {"completion":null}',
                model: this.options.model ?? aiConfig.model,
                timeoutMs: 30_000,
                signal: controller.signal,
                loadDefaultMcpConfig: false,
                onPermissionRequest: denyAllPermissions,
                client: warmClient as never,
            });
        } catch {
            // Pre-warm is best-effort; failures are silently tolerated.
        } finally {
            clearTimeout(timeout);
        }
    }

    async getCompletion(request: PromptAutocompleteRequest): Promise<PromptAutocompleteResponse> {
        const prefix = request.prefix ?? '';
        const trimmedPrefix = prefix.replace(/^\s+/, '');
        if (!trimmedPrefix || trimmedPrefix.length < MIN_PREFIX_LEN || trimmedPrefix.length > MAX_PREFIX_LEN) {
            return { completion: null };
        }

        const prefs = this.readPreferences();
        if (prefs.promptAutocomplete?.enabled !== true) {
            return { completion: null };
        }

        const mode = request.mode ?? 'hybrid';
        const historyFallback = mode === 'ai' ? null : this.getHistoryFallback(prefix);
        if (mode === 'history') {
            return historyFallback ?? { completion: null };
        }

        const aiConfig = resolveAiConfig(prefs, mode);
        if (!aiConfig.enabled || !this.options.aiService) {
            return historyFallback ?? { completion: null };
        }

        const canIncludeHistory = aiConfig.includeGlobalHistory || !!request.workspaceId;
        const context = canIncludeHistory
            ? this.options.store.getPromptAutocompleteContext?.(prefix, {
                workspaceId: request.workspaceId,
                processId: request.processId,
                limit: aiConfig.maxHistoryItems,
                includeGlobalHistory: aiConfig.includeGlobalHistory,
            }) ?? createEmptyPromptAutocompleteContext()
            : createEmptyPromptAutocompleteContext();

        const cacheKey = buildCacheKey(request, mode, trimmedPrefix, context.historyFingerprint, aiConfig.model);
        const cached = this.readCache(cacheKey);
        if (cached) return cached;

        const aiResponse = await this.generateAiCompletion(
            prefix,
            context,
            aiConfig,
        );
        const response = aiResponse ?? historyFallback ?? { completion: null };
        this.writeCache(cacheKey, response);
        return response;
    }

    private readPreferences(): GlobalPreferences {
        if (!this.options.dataDir) return {};
        return readGlobalPreferences(this.options.dataDir);
    }

    private getHistoryFallback(prefix: string): PromptAutocompleteResponse | null {
        const result = this.options.store.getBestPromptCompletion?.(prefix, { minPrefixLen: MIN_PREFIX_LEN });
        if (!result?.completion) return null;
        return {
            completion: result.completion,
            source: 'history',
            historySource: result.source,
        };
    }

    private async generateAiCompletion(
        prefix: string,
        context: PromptAutocompleteContext,
        config: PromptAutocompleteSettings,
    ): Promise<PromptAutocompleteResponse | null> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
        try {
            const warmClient = await this.getOrCreateWarmClient();
            const result = await this.options.aiService!.sendMessage({
                prompt: promptCompletionPrompt(prefix, context),
                model: this.options.model ?? config.model,
                timeoutMs: config.timeoutMs,
                signal: controller.signal,
                loadDefaultMcpConfig: false,
                onPermissionRequest: denyAllPermissions,
                ...(warmClient ? { client: warmClient as never } : {}),
            }) as SDKInvocationResult;
            if (!result.success || !result.response) return null;
            const completion = readPromptCompletion(result.response, prefix, config.maxCompletionChars);
            return completion ? { completion, source: 'ai' } : null;
        } catch {
            return null;
        } finally {
            clearTimeout(timeout);
        }
    }

    private readCache(key: string): PromptAutocompleteResponse | null {
        const entry = this.cache.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            this.cache.delete(key);
            return null;
        }
        return entry.response;
    }

    private writeCache(key: string, response: PromptAutocompleteResponse): void {
        const ttl = response.completion ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
        this.cache.set(key, {
            response,
            expiresAt: Date.now() + ttl,
        });
    }
}

function resolveAiConfig(prefs: GlobalPreferences, mode: PromptAutocompleteMode): PromptAutocompleteSettings {
    return promptAutocompleteSettings(prefs.promptAutocomplete?.ai, mode === 'ai');
}

function createEmptyPromptAutocompleteContext(): PromptAutocompleteContext {
    return {
        exactPrefixMatches: [],
        recentWorkspacePrompts: [],
        recentProcessTurns: [],
        historyFingerprint: '0::0',
    };
}

function buildCacheKey(
    request: PromptAutocompleteRequest,
    mode: PromptAutocompleteMode,
    normalizedPrefix: string,
    historyFingerprint: string,
    model: string,
): string {
    return [
        request.workspaceId ?? '',
        request.processId ?? '',
        request.surface ?? '',
        mode,
        normalizedPrefix,
        historyFingerprint,
        model,
    ].join('\x1f');
}
