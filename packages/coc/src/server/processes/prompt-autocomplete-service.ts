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
    promptAutocompleteModel,
    promptCompletionPrompt,
    readPromptCompletionResult,
    type PromptAutocompleteSettings,
    type PromptAutocompleteStatus,
    type PromptAutocompleteSelection,
} from '@plusplusoneplusplus/coc-native';
import { denyAllPermissions } from '../../agents';
import { readGlobalPreferences, type GlobalPreferences } from '../preferences-handler';
import { getServerLogger } from '../logging/server-logger';

/** How much later the session's own time limit is, so that the model is stopped before its session is left. */
const STOP_GRACE_MS = 5_000;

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
    /** Diagnostics from the prompt-completion owner, when coc-server serves it. */
    serverStatus?: () => Promise<PromptAutocompleteStatus | undefined>;
}

interface CacheEntry {
    expiresAt: number;
    response: PromptAutocompleteResponse;
}

const MIN_PREFIX_LEN = 3;
const MAX_PREFIX_LEN = 500;
const POSITIVE_CACHE_TTL_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 8_000;
const MODEL_LIST_TTL_MS = 30_000;

export class PromptAutocompleteService {
    private readonly cache = new Map<string, CacheEntry>();
    private warmClientPromise: Promise<unknown> | null = null;
    private modelList: { expiresAt: number; promise: ReturnType<AutocompleteAiService['listModels']> } | undefined;
    private modelError: PromptAutocompleteStatus | undefined;
    private readonly unusable = new Map<string, number>();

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
        const status = await this.resolveModel(aiConfig.model);
        if (status.error || !status.model) {return;}
        const warmClient = await this.getOrCreateWarmClient();
        if (!warmClient || !this.options.aiService) return;
        try {
            const result = await this.askModel('Reply with JSON only: {"completion":null}', status.model, 30_000, status.reasoningEffort);
            if (!result.success) {this.recordModelError(status.model, result.error ?? 'AI request failed');}
        } catch (error) {
            this.recordModelError(status.model, error);
        }
    }

    async status(): Promise<PromptAutocompleteStatus> {
        const prefs = this.readPreferences();
        if (prefs.promptAutocomplete?.enabled !== true || prefs.promptAutocomplete.ai?.enabled === false) {return {};}
        const remote = await this.options.serverStatus?.();
        if (remote) {return remote;}
        const { model, error } = await this.resolveModel(resolveAiConfig(prefs, 'hybrid').model);
        const status = { ...(model ? { model } : {}), ...(error ? { error } : {}) };
        return !status.error && this.modelError && this.modelError.model === status.model ? this.modelError : status;
    }

    private async resolveModel(requested: string): Promise<PromptAutocompleteSelection> {
        requested = this.options.model ?? requested;
        try {
            const ai = this.options.aiService;
            if (!ai) {throw new Error('AI service unavailable');}
            if (!this.modelList || this.modelList.expiresAt <= Date.now()) {
                this.modelList = { expiresAt: Date.now() + MODEL_LIST_TTL_MS, promise: ai.listModels() };
            }
            const selected = promptAutocompleteModel(await this.modelList.promise, requested, Object.fromEntries(this.unusable));
            return !selected.model && this.unusable.size && this.modelError ? this.modelError : selected;
        } catch (error) {
            this.modelList = undefined;
            const message = error instanceof Error ? error.message : String(error);
            getServerLogger().warn({ err: message }, 'typing suggestion model discovery failed');
            return { ...(requested ? { model: requested } : {}), error: requested ? `Model "${requested}": ${message}` : message };
        }
    }

    private recordModelError(model: string, error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        this.modelError = { model, error: message.includes(`"${model}"`) ? message : `Model "${model}": ${message}` };
        this.modelList = undefined;
        getServerLogger().warn({ model, err: message }, 'typing suggestion model failed');
    }

    private recordUnusable(model: string): void {
        const error = `Model "${model}" answered, but not with a usable suggestion.`;
        this.modelError = { model, error };
        this.unusable.set(model, (this.unusable.get(model) ?? 0) + 1);
        getServerLogger().warn({ model, err: error }, 'typing suggestion reply unusable');
    }

    /** The model's reply; rejects after `limitMs`, while the model is being stopped. */
    private async askModel(prompt: string, model: string, limitMs: number, reasoningEffort?: PromptAutocompleteSelection['reasoningEffort']): Promise<SDKInvocationResult> {
        const controller = new AbortController();
        let timeout: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
                controller.abort();
                reject(new Error(`No completion after ${limitMs}ms`));
            }, limitMs);
        });
        const ask = async () => {
            const client = await this.getOrCreateWarmClient();
            controller.signal.throwIfAborted();
            return await this.options.aiService!.sendMessage({
                prompt,
                model,
                ...(reasoningEffort ? { reasoningEffort } : {}),
                timeoutMs: limitMs + STOP_GRACE_MS,
                signal: controller.signal,
                loadDefaultMcpConfig: false,
                onPermissionRequest: denyAllPermissions,
                ...(client ? { client: client as never } : {}),
            }) as SDKInvocationResult;
        };
        try {
            return await Promise.race([ask(), late]);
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
        const status = await this.resolveModel(aiConfig.model);
        if (status.error || !status.model) {return historyFallback ?? { completion: null };}
        aiConfig.model = status.model;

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
            status.reasoningEffort,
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
        reasoningEffort?: PromptAutocompleteSelection['reasoningEffort'],
    ): Promise<PromptAutocompleteResponse | null> {
        try {
            const result = await this.askModel(promptCompletionPrompt(prefix, context), config.model, config.timeoutMs, reasoningEffort);
            if (!result.success) {
                this.recordModelError(config.model, result.error ?? 'AI request failed');
                return null;
            }
            const completion = readPromptCompletionResult(result.response ?? '', prefix, config.maxCompletionChars);
            if (completion.kind === 'invalid') {
                this.recordUnusable(config.model);
                return null;
            }
            this.unusable.delete(config.model);
            if (this.modelError?.model === config.model) {this.modelError = undefined;}
            return completion.kind === 'suggestion' ? { completion: completion.completion, source: 'ai' } : null;
        } catch (error) {
            this.recordModelError(config.model, error);
            return null;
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
