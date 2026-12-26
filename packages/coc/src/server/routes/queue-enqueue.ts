/** Adds tasks to the queue, with the chat, note binding and project claim that belong to them. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mergeEffortTiersWithDefaults, isEffortTierKey, resolveModelForProvider } from '../../agents';
import { toQueueProcessId, isQueueProcessId, toTaskId, getProcessInfo } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import { QueueOpError } from '../queue/queue-ops';
import {
    enqueueViaBridge,
    type QueueRouteContext,
    type ResolveDefaultProviderOptions,
} from './queue-shared';
import { NoteChatBindingStore, normalizeRelativeNotePath, noteSectionPath, isWireAttachmentArray, processMessageAttachments, validateAttachments, computeMessagePreview } from '@plusplusoneplusplus/coc-native';
import { isChatPayload, isDreamRunPayload, normalizeChatMode, resolveChatProvider, type ChatPayload, type ChatProvider, type DreamRunPayload } from '../tasks/task-types';
import { availableEffortTier } from '../tasks/available-effort-tier';
import { isAutoProviderRoutingRequested } from '../tasks/auto-provider-routing';
import type { AutoProviderResolutionResult } from '@plusplusoneplusplus/coc-shared/coc';
import { readEffectiveDisabledLlmTools } from '../preferences-handler';
import { claimRepoGroupOrchestrator, isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { queuedTaskToProcess } from '../processes/chat-read-ops';
import { processOperationAdmission } from '../processes/process-operation-admission';

type ResolvedDefaultProviderResolution = AutoProviderResolutionResult & { provider: ChatProvider };

export interface QueueEnqueueOps {
    /**
     * Enqueues a task that is checked and prepared already, with its note binding and its project's claim; answers its id.
     * `rootPath` is its queue's folder when the caller chose it already.
     */
    add(input: CreateTaskInput, rootPath?: string): Promise<string>;
}

export function createQueueEnqueueOps(ctx: QueueRouteContext): QueueEnqueueOps {
    const { bridge, store, globalWorkspaceRootPath, state } = ctx;
    const enqueue = async (input: CreateTaskInput, rootPath?: string): Promise<string> => {
        const taskId = await enqueueViaBridge(input, bridge, state, globalWorkspaceRootPath, store, rootPath);
        if (store && input.type === 'chat' && isChatPayload(input.payload) && !input.payload.processId) {
            const processId = toQueueProcessId(taskId);
            try {
                // Publish the conversation before answering; prepare its first turn only when it runs.
                await processOperationAdmission.runExclusive(processId, async () => {
                    if (await getProcessInfo(store, processId)) return;
                    const task = bridge.findManagerForTask(taskId)?.getTask(taskId);
                    if (!task || !isChatPayload(task.payload)) throw new Error('The new chat task is unavailable');
                    const payload = task.payload;
                    const process = queuedTaskToProcess(task);
                    const prompt = payload.prompt ?? '';
                    const model = task.config.model ?? payload.model;
                    const note = payload.context?.noteChat;
                    await store.addProcess({
                        ...process,
                        title: undefined,
                        customTitle: payload.customTitle,
                        promptPreview: prompt.slice(0, 200),
                        lastMessagePreview: computeMessagePreview(prompt),
                        fullPrompt: prompt,
                        parentProcessId: payload.context?.spawnedFromProcessId,
                        metadata: {
                            ...process.metadata,
                            type: task.type,
                            initialTurnPending: true,
                            priority: task.priority,
                            workspaceId: payload.workspaceId || task.repoId,
                            provider: payload.provider ?? ctx.getDefaultProvider?.() ?? 'copilot',
                            model,
                            ...(note ? { notePath: note.notePath, noteTitle: note.noteTitle, noteChatScope: note.scope } : {}),
                        },
                    });
                });
            } catch (error) {
                bridge.findManagerForTask(taskId)?.cancelTask(taskId);
                throw error;
            }
        }
        return taskId;
    };

    /**
     * Note-chat binding store. Lazily resolved because we only need it when an
     * enqueued chat payload carries a `notePath`.
     */
    let bindingStore: NoteChatBindingStore | undefined;
    const getBindingStore = (): NoteChatBindingStore | undefined => {
        if (store) bindingStore ??= new NoteChatBindingStore(store.getDatabase());
        return bindingStore;
    };

    /**
     * If the just-enqueued task is a per-note chat, persist a note→task
     * binding so the Notes view can resolve the chat by path on reload.
     */
    const maybeBindNoteChat = (input: { type: string; payload: unknown }, taskId: string): void => {
        const binding = resolveNoteChatBinding(input);
        if (!binding) return;
        const bs = getBindingStore();
        if (!bs) return;
        try {
            bs.bind(binding.workspaceId, binding.notePath, taskId);
        } catch (err) {
            process.stderr.write(
                `[Queue] note-chat bind failed taskId=${taskId} notePath=${binding.notePath}: ${(err as Error).message}\n`,
            );
        }
    };

    const add = async (input: CreateTaskInput, rootPath?: string): Promise<string> => {
        try {
            const taskId = await enqueue(input, rootPath);
            process.stderr.write(`[Queue] enqueue task=${taskId} type=${input.type} priority=${input.priority} repoId=${input.repoId || '-'}\n`);
            maybeBindNoteChat(input, taskId);
            await claimProjectOrchestrator(input, taskId, ctx);
            return taskId;
        } catch (err) {
            throw new QueueOpError(400, err instanceof Error ? err.message : 'Failed to enqueue task');
        }
    };

    return { add };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Why a task can't be restarted on another provider, or `undefined` when it
 * can. Only plain Ask/Autopilot chats qualify: orchestrated runs (Ralph,
 * workflow-owned children) and Sentinels carry state
 * tied to the original run.
 */
export function getRestartUnsupportedReason(type: unknown, payload: Record<string, unknown>): string | undefined {
    if (type !== 'chat' || payload.kind !== 'chat') return 'Only chat tasks can be restarted on another provider';
    // Queue validation defaults a missing first-turn mode to autopilot.
    const mode = payload.mode === undefined ? 'autopilot' : normalizeChatMode(payload.mode);
    if (mode !== 'ask' && mode !== 'autopilot') {
        return `Chats in '${String(payload.mode)}' mode can't be restarted on another provider`;
    }
    const context = payload.context as Record<string, unknown> | undefined;
    if (context && (context.ralph || context.taskGroup)) {
        return 'Orchestrated chats can\'t be restarted on another provider';
    }
    return undefined;
}

/** Whether `/browser` may give a new chat of this workspace a browser. */
export function allowsBrowserMode(ctx: Pick<QueueRouteContext, 'browserControlEnabled' | 'dataDir'>, workspaceId: string): boolean {
    return ctx.browserControlEnabled?.() === true
        && (!ctx.dataDir || !readEffectiveDisabledLlmTools(ctx.dataDir, workspaceId).includes('browser'));
}

/**
 * coc-server has the same rules in core `queue_ops/create.rs`: change both.
 * @internal exported for tests
 */
export async function prepareTaskForEnqueue(
    input: CreateTaskInput,
    ctx: Pick<
        QueueRouteContext,
        'getDefaultProvider' | 'resolveDefaultProvider' | 'isAutoProviderRoutingActive'
        | 'getEffortTiersForProvider'
        | 'browserControlEnabled' | 'dataDir'
    >,
): Promise<void> {
    const payload = input.payload;
    if (payload.kind === 'chat' && !payload.processId && !payload.resumedFrom) {
        const workspaceId = payload.workspaceId;
        const active = typeof workspaceId === 'string' && allowsBrowserMode(ctx, workspaceId)
            && /(?:^|\s)\/browser(?=\s|$)/i.test(String(payload.prompt ?? ''));
        const { browserMode: _ignored, ...context } = (payload.context ?? {}) as Record<string, unknown>;
        if (active || _ignored !== undefined) {
            payload.context = { ...context, ...(active ? { browserMode: true } : {}) };
        }
        normalizeOrchestratorRequest(payload as unknown as ChatPayload);
    }
    await resolveDefaultProviderForTask(input, ctx);
    const explicitModel = typeof input.config.model === 'string' && input.config.model.length > 0;
    const explicitEffort = input.config.reasoningEffort;
    resolveEffortTierConfig(input, ctx);
    const tier = (input.config as { afterEffortTier?: unknown }).afterEffortTier;
    // Auto provider routing leaves the model unset until execution.
    if (!explicitModel && isEffortTierKey(tier) && input.config.model) {
        const provider = resolveChatProvider(payload.provider) ?? ctx.getDefaultProvider?.() ?? 'copilot';
        const selected = await availableEffortTier(provider, tier, {
            model: input.config.model, reasoningEffort: input.config.reasoningEffort,
        }, explicitEffort, { deferMissingModels: true });
        input.config.model = selected.model;
        (input.config as { reasoningEffort?: string }).reasoningEffort = selected.reasoningEffort ?? undefined;
    }
}

/**
 * A new chat asking to be its project's orchestrator always runs as a read-only
 * Ask chat (its orchestrator profile removes write tools); outside a project
 * (repo group) the request is dropped.
 * @internal exported for tests
 */
export function normalizeOrchestratorRequest(payload: ChatPayload): void {
    const context = payload.context as Record<string, unknown> | undefined;
    if (context?.orchestrator === undefined) return;
    const { orchestrator, ...rest } = context;
    if (orchestrator === true && typeof payload.workspaceId === 'string' && isRepoGroupWorkspaceId(payload.workspaceId)) {
        payload.mode = 'ask';
        payload.context = { ...rest, orchestrator: true } as ChatPayload['context'];
        return;
    }
    payload.context = (Object.keys(rest).length > 0 ? rest : undefined) as ChatPayload['context'];
}

/** Record a queued orchestrator chat on its project, unless the project already has a live one. */
export async function claimProjectOrchestrator(input: CreateTaskInput, taskId: string, ctx: Pick<QueueRouteContext, 'dataDir' | 'store'> & { bridge?: Pick<QueueRouteContext['bridge'], 'findManagerForTask'> }): Promise<void> {
    const payload = input.payload;
    if (!ctx.dataDir || !ctx.store || !isChatPayload(payload) || payload.processId || payload.context?.orchestrator !== true || !payload.workspaceId) return;
    try {
        const isQueued = (processId: string) => isQueueProcessId(processId) && !!ctx.bridge?.findManagerForTask(toTaskId(processId))?.getTask(toTaskId(processId));
        await claimRepoGroupOrchestrator(ctx.dataDir, ctx.store, payload.workspaceId, toQueueProcessId(taskId), isQueued);
    } catch (err) {
        getLogger().warn(LogCategory.AI, `Could not record the project orchestrator: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * @internal exported for tests
 */
export async function resolveDefaultProviderForTask(input: CreateTaskInput, ctx: Pick<QueueRouteContext, 'getDefaultProvider' | 'resolveDefaultProvider' | 'isAutoProviderRoutingActive'>): Promise<void> {
    const payload = input.payload;
    if (isDreamRunPayload(payload)) {
        await resolveDreamRunProviderForTask(input, ctx);
        return;
    }
    if (!isChatPayload(payload)) return;
    if (isChatProvider(payload.provider)) return;
    if (typeof payload.processId === 'string' && payload.processId.trim()) return;

    const autoRequested = isAutoProviderRoutingRequested(payload.context);
    const autoRoutingActive = ctx.isAutoProviderRoutingActive?.() === true;
    if (!autoRequested && !autoRoutingActive) return;
    if (autoRequested && ctx.isAutoProviderRoutingActive && !autoRoutingActive) {
        throw new Error('Auto provider routing requires features.autoAgentProviderRouting: true.');
    }

    markAutoProviderRoutingRequested(payload);
}

async function resolveDreamRunProviderForTask(input: CreateTaskInput, ctx: Pick<QueueRouteContext, 'getDefaultProvider' | 'resolveDefaultProvider' | 'isAutoProviderRoutingActive'>): Promise<void> {
    const payload = input.payload;
    if (!isDreamRunPayload(payload)) return;
    if (isChatProvider(payload.provider)) {
        resolveDreamRunModelForProvider(input, payload.provider);
        return;
    }

    const autoRequested = isAutoProviderRoutingRequested(payload.context);
    const autoRoutingActive = ctx.isAutoProviderRoutingActive?.() === true;
    if (autoRequested && ctx.isAutoProviderRoutingActive && !autoRoutingActive) {
        throw new Error('Auto provider routing requires features.autoAgentProviderRouting: true.');
    }

    const fallbackProvider = ctx.getDefaultProvider?.() ?? 'copilot';
    const resolution: ResolvedDefaultProviderResolution = autoRequested || autoRoutingActive
        ? await resolveDefaultProviderResolution(ctx, { forceAuto: autoRequested })
        : { ...concreteDefaultProviderResolution(fallbackProvider), provider: fallbackProvider };
    payload.provider = resolution.provider;
    if (resolution.selectedByAuto) {
        markResolvedAutoProviderRouting(payload, resolution);
    }
    resolveDreamRunModelForProvider(input, resolution.provider);
}

function resolveDreamRunModelForProvider(input: CreateTaskInput, provider: ChatProvider): void {
    const payload = input.payload as Record<string, unknown>;
    const config = input.config as Record<string, unknown>;
    const rawModel = typeof config.model === 'string' && config.model.trim()
        ? config.model
        : typeof payload.model === 'string' && payload.model.trim()
            ? payload.model
            : undefined;
    if (!rawModel) return;

    const resolvedModel = resolveModelForProvider(provider, rawModel);
    if (resolvedModel.coerced) {
        // A default nobody chose is skipped; a chosen model the agent can't run is refused.
        if (config.modelIsDefault !== true) {
            const agent = { claude: 'Claude', codex: 'Codex', copilot: 'Copilot' }[provider as string] ?? 'Freehand';
            throw new QueueOpError(400, `The model ${rawModel.trim()} can't be used with ${agent}. Pick one of ${agent}'s models, or leave the model out.`);
        }
        getLogger().warn(
            LogCategory.AI,
            `[Queue] Dropping default model '${resolvedModel.requestedModel}' because provider '${provider}' does not support it; using provider default.`,
        );
    }

    if (resolvedModel.model) {
        config.model = resolvedModel.model;
        payload.model = resolvedModel.model;
    } else {
        delete config.model;
        delete payload.model;
    }
}

function markAutoProviderRoutingRequested(payload: ChatPayload): void {
    payload.context = {
        ...payload.context,
        autoProviderRouting: { requested: true },
    };
}

function markResolvedAutoProviderRouting(payload: DreamRunPayload, resolution: ResolvedDefaultProviderResolution): void {
    payload.context = {
        ...payload.context,
        autoProviderRouting: {
            requested: true,
            selectedByAuto: true,
            provider: resolution.provider,
            fallbackUsed: resolution.fallbackUsed,
            warnings: resolution.warnings,
            decisions: resolution.decisions,
            ...(resolution.fallback ? { fallback: resolution.fallback } : {}),
        },
    };
}

async function resolveDefaultProviderResolution(
    ctx: Pick<QueueRouteContext, 'getDefaultProvider' | 'resolveDefaultProvider'>,
    options?: ResolveDefaultProviderOptions,
): Promise<ResolvedDefaultProviderResolution> {
    const resolution = ctx.resolveDefaultProvider
        ? await ctx.resolveDefaultProvider(options)
        : concreteDefaultProviderResolution(ctx.getDefaultProvider?.() ?? 'copilot');
    if (!isChatProvider(resolution.provider)) {
        throw new Error(resolution.error ?? 'Default provider resolution did not select a concrete provider.');
    }
    return { ...resolution, provider: resolution.provider };
}

function concreteDefaultProviderResolution(provider: ChatProvider): AutoProviderResolutionResult {
    return {
        provider,
        selectedByAuto: false,
        fallbackUsed: false,
        decisions: [],
        warnings: [],
    };
}

/**
 * @internal exported for tests
 */
export function resolveEffortTierConfig(input: CreateTaskInput, ctx: Pick<QueueRouteContext, 'getDefaultProvider' | 'getEffortTiersForProvider'>): void {
    const config = input.config as Record<string, unknown>;
    const rawTier = config.effortTier;
    if (rawTier === undefined) return;
    delete config.effortTier;

    if (!isEffortTierKey(rawTier)) return;

    // Preserve the launched tier on the task config so process creation can seed
    // it onto the conversation record as `metadata.afterEffortTier` (AC-01).
    // `effortTier` itself is consumed/deleted above (resolved into model +
    // reasoningEffort for execution), so this dedicated field is what survives to
    // the lifecycle runner for per-chat after-tier read-back.
    config.afterEffortTier = rawTier;

    const payload = input.payload as Record<string, unknown> | undefined;

    // Auto routing picks the provider at execution, not here. Seeding a model now
    // would resolve the tier against whichever provider happens to be the default,
    // and execution would then coerce that model away for the provider Auto really
    // chose — dropping the tier the user asked for. Leave model/reasoningEffort
    // unset and let the runner resolve `afterEffortTier` once the provider is known.
    if (payload && (isChatPayload(payload) || isDreamRunPayload(payload))
        && !isChatProvider(payload.provider) && isAutoProviderRoutingRequested(payload.context)) return;

    const provider = isChatProvider(payload?.provider)
        ? payload.provider
        : (ctx.getDefaultProvider?.() ?? 'copilot');
    const tiers = mergeEffortTiersWithDefaults(provider, ctx.getEffortTiersForProvider?.(provider));
    const tier = tiers[rawTier];
    if (!tier) return;

    if (typeof config.model !== 'string' || config.model.length === 0) {
        config.model = tier.model;
    }
    if (typeof config.reasoningEffort !== 'string' || config.reasoningEffort.length === 0) {
        if (tier.reasoningEffort !== null) {
            config.reasoningEffort = tier.reasoningEffort;
        } else {
            delete config.reasoningEffort;
        }
    }
}

function isChatProvider(value: unknown): value is ChatProvider {
    return value === 'copilot' || value === 'codex' || value === 'claude' || value === 'freehand';
}

/**
 * Decide whether a just-enqueued task should create a note-chat binding, and with
 * what key (workspaceId + the normalized path the row is keyed on). Returns null
 * when no binding should be created.
 *
 * A binding is created only for a `type:'chat'` task whose `context.noteChat`
 * carries a note path AND is not declared Workspace scope:
 *
 * - `per-workspace` — the note path is first-message context only; it must NOT
 *   create or replace that note's per-note binding (AC-04). Never binds.
 * - `per-section` — binds the note's nearest parent folder, so every note under
 *   that folder resolves to the same chat. A note at the notes root has no
 *   parent folder and falls back to a per-note binding — which is exactly where
 *   the client's section resolution looks in that case too, so the two agree.
 * - `per-note`, or an omitted scope (the legacy default, so existing callers are
 *   unaffected) — binds that single note.
 *
 * @internal exported for tests
 */
export function resolveNoteChatBinding(
    input: { type: string; payload: unknown },
): { workspaceId: string; notePath: string } | null {
    if (input.type !== 'chat') return null;
    const payload = input.payload as {
        workspaceId?: unknown;
        context?: { noteChat?: { notePath?: unknown; scope?: unknown } };
    } | undefined;
    const noteChat = payload?.context?.noteChat;
    // Workspace-scope chats reference the note path only for context — never bind.
    if (noteChat?.scope === 'per-workspace') return null;
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId : undefined;
    if (!workspaceId) return null;
    const notePath = normalizeRelativeNotePath(noteChat?.notePath);
    if (!notePath) return null;
    if (noteChat?.scope === 'per-section') {
        return { workspaceId, notePath: noteSectionPath(notePath) ?? notePath };
    }
    return { workspaceId, notePath };
}

/**
 * If `payload.attachments` is the wire AttachmentPayload[] format produced by
 * the SPA's NewChatArea (objects with a `dataUrl` field), decode them into
 * temp files and rewrite `payload` to the shapes the chat executor expects:
 *
 *   - payload.images            string[]   data URLs (images only) — used both
 *                                          for AI image attachments and for
 *                                          rendering the initial user turn
 *   - payload.attachments       Attachment[] (SDK form, file-path references)
 *                                          — pre-built so the executor can use
 *                                          them directly without re-decoding
 *   - payload.imageTempDir      string     per-turn upload dir; admitted images
 *                                          remain, non-image files are cleaned
 *   - payload.fileAttachmentMeta FileAttachmentMeta[] — per-attachment display meta
 *
 * Text-file attachments have their content appended to `payload.prompt` so the
 * AI sees them in-context (mirrors the follow-up route).
 *
 * If `payload.attachments` is already in SDK form (or absent), this is a no-op.
 *
 * Idempotent and safe to call before any non-chat payload — exits early when
 * `payload.kind !== 'chat'`.
 */
/**
 * @internal exported for tests
 */
export function decodeChatPayloadAttachments(payload: Record<string, unknown>): string | undefined {
    if (payload.kind !== 'chat') return;
    if (!isWireAttachmentArray(payload.attachments)) return;

    const { payloads } = validateAttachments(payload.attachments);
    if (payloads.length === 0) {
        delete payload.attachments;
        return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
    const result = processMessageAttachments(
        { attachments: payloads } as Record<string, unknown>,
        tempDir,
    );

    if (result.sdkAttachments.length > 0) {
        payload.attachments = result.sdkAttachments;
    } else {
        delete payload.attachments;
        // No usable attachments — drop the empty temp dir.
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* non-fatal */ }
        return;
    }

    if (result.validatedImages && result.validatedImages.length > 0) {
        payload.images = result.validatedImages;
    }
    payload.imageTempDir = result.imageTempDir;
    if (result.fileAttachmentMeta && result.fileAttachmentMeta.length > 0) {
        payload.fileAttachmentMeta = result.fileAttachmentMeta;
    }

    if (result.textContext) {
        const existingPrompt = typeof payload.prompt === 'string' ? payload.prompt : '';
        payload.prompt = existingPrompt + result.textContext;
    }
    return tempDir;
}
