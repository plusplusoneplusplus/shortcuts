/**
 * AI-assisted creation, improvement, and explicit draft application for work
 * items, goals, and child tasks. Persistent item reads/writes are origin-scoped;
 * workspaceId is required to select the concrete clone used by the AI generator.
 * The draft ops are review-before-save; the apply op persists only
 * when the user explicitly invokes it against a fresh saved item snapshot.
 *
 * Ops, called by WorkItemService (all gated behind the `workItems.aiAuthoring`
 * feature flag):
 *   draftNewItem      — Generate a draft for a new work item from a free-text prompt.
 *   draftImprovement  — Generate an improvement draft for an existing work item.
 *   applyDraft        — Generate and apply an AI draft to an existing local-only
 *                       work-item, creating the next immutable plan/content version.
 *
 * Response shape:
 *   { kind: 'clarification', questions: string[], clarificationCount: number }
 *   { kind: 'draft', workItem: WorkItemDraftFields, goal?: string, childTasks?: ChildTaskDraft[] }
 *
 * Draft data is ephemeral unless the caller uses the explicit apply op.
 *
 * NOTE: LLM integration is injected via `generateNewItemDraft` / `generateImproveDraft`.
 * The ops fail with a 500 when no generator is provided.
 */

import * as crypto from 'crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { APIError, badRequest, forbidden, internalError, notFound } from '../errors';
import type { WorkItem, WorkItemChange, WorkItemPlanVersion, WorkItemStore, WorkItemType } from './types';
import { WORK_ITEM_TYPES, HIERARCHY_CONTAINER_TYPES } from './types';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { clearWorkItemResponseCacheForWorkspace } from './work-item-response-cache';
import { resolveWorkItemScope, type ResolvedWorkItemScope, type WorkItemOpScope } from './work-item-scope';

// ============================================================================
// Public Types
// ============================================================================

/** Fields that a draft can carry for a work item (all optional — LLM may omit some). */
export interface WorkItemDraftFields {
    title?: string;
    description?: string;
    priority?: 'high' | 'normal' | 'low';
    tags?: string[];
    /** Markdown plan / goal content (maps to `plan.content` on the work item). */
    plan?: string;
    /** For `goal` type items: success criteria. */
    successCriteria?: string;
    /** Work item type suggested by the AI. */
    type?: WorkItemType;
}

/** A drafted child task (leaf work item) for a hierarchy breakdown. */
export interface ChildTaskDraft {
    title: string;
    description?: string;
    /** 'work-item' or 'bug' — child leaf types. */
    type?: 'work-item' | 'bug';
}

/** Response when the AI needs more information before generating a draft. */
export interface ClarificationResponse {
    kind: 'clarification';
    /** Up to 3 concise clarification questions. */
    questions: string[];
    /** Total number of clarification rounds completed so far (0-based). */
    clarificationCount: number;
}

/** Response when the AI has produced a complete draft. */
export interface DraftResponse {
    kind: 'draft';
    /** The generated work item fields. */
    workItem: WorkItemDraftFields;
    /** Optional goal/plan markdown stored as `plan.content`. */
    goal?: string;
    /** Optional child task breakdown (only populated when hierarchy is applicable). */
    childTasks?: ChildTaskDraft[];
}

export type AiDraftResponse = ClarificationResponse | DraftResponse;

// ============================================================================
// Request Bodies
// ============================================================================

/**
 * Input of `draftNewItem`.
 */
export interface NewWorkItemAiDraftRequest {
    /** Free-text user prompt describing the feature / problem. Required. */
    prompt: string;
    /** Hint for the type to generate (defaults to 'work-item'). */
    type?: WorkItemType;
    /** Parent work item ID for hierarchy context. */
    parentId?: string;
    /**
     * Answers to previous clarification questions.
     * Pass to continue a clarification round (count 1-3).
     */
    clarificationAnswers?: string[];
    /** Number of clarification rounds already completed (0 = first request). */
    clarificationCount?: number;
}

/**
 * Input of `draftImprovement`.
 */
export interface ImproveWorkItemAiDraftRequest {
    /** Instruction for what to improve / what to generate. Required. */
    prompt: string;
    /** Which aspects to draft ('fields', 'goal', 'childTasks'). Defaults to ['fields', 'goal']. */
    targets?: Array<'fields' | 'goal' | 'childTasks'>;
    /**
     * Answers to previous clarification questions.
     */
    clarificationAnswers?: string[];
    /** Number of clarification rounds already completed. */
    clarificationCount?: number;
}

/**
 * Input of `applyDraft`.
 *
 * The base fields are optimistic concurrency guards captured from the item
 * detail before the AI request starts. They are checked before and after the AI
 * call so generated content cannot silently overwrite newer saved edits.
 */
export interface ApplyWorkItemAiDraftRequest extends ImproveWorkItemAiDraftRequest {
    /** Work item updatedAt value the caller reviewed before starting AI drafting. */
    baseUpdatedAt: string;
    /** Optional current content version the caller reviewed. Use null for no current version. */
    baseContentVersion?: number | null;
    /** Optional summary stored on the immutable plan/content version. */
    summary?: string;
    /** Optional reason stored on the immutable plan/content version. */
    reason?: string;
}

export interface AppliedWorkItemAiDraftResponse {
    kind: 'applied';
    item: WorkItem;
    plan: WorkItemPlanVersion;
    version: number;
    previousVersion?: number;
}

export type ApplyWorkItemAiDraftResponse = ClarificationResponse | AppliedWorkItemAiDraftResponse;

// ============================================================================
// AI Generator Contracts (injected)
// ============================================================================

/** Context passed to the generator for a new work item draft. */
export interface NewItemDraftContext {
    workspaceId: string;
    prompt: string;
    type: WorkItemType;
    parentId?: string;
    clarificationAnswers?: string[];
    clarificationCount: number;
    hierarchyEnabled: boolean;
}

/** Context passed to the generator for an existing work item improvement draft. */
export interface ImproveItemDraftContext {
    workspaceId: string;
    workItemId: string;
    title: string;
    description: string;
    currentPlan?: string;
    type?: WorkItemType;
    prompt: string;
    targets: Array<'fields' | 'goal' | 'childTasks'>;
    clarificationAnswers?: string[];
    clarificationCount: number;
    hierarchyEnabled: boolean;
}

export type GenerateNewItemDraftFn = (ctx: NewItemDraftContext) => Promise<AiDraftResponse>;
export type GenerateImproveItemDraftFn = (ctx: ImproveItemDraftContext) => Promise<AiDraftResponse>;

// ============================================================================
// Ops Context
// ============================================================================

export interface WorkItemAiOpsContext {
    workItemStore: WorkItemStore;
    processStore: ProcessStore;
    /** Returns true when the workItems.aiAuthoring feature flag is enabled. */
    getAiAuthoringEnabled: () => boolean;
    /** Returns true when the durable Work Items/Goals workflow flag is enabled. */
    getWorkflowEnabled?: () => boolean;
    /** Returns true when the workItems.hierarchy feature flag is enabled. */
    getHierarchyEnabled?: () => boolean;
    getWsServer?: () => ProcessWebSocketServer;
    /** AI generator for new work item drafts (injected; absent until LLM integration). */
    generateNewItemDraft?: GenerateNewItemDraftFn;
    /** AI generator for improving existing work item drafts (injected; absent until LLM integration). */
    generateImproveItemDraft?: GenerateImproveItemDraftFn;
}

// ============================================================================
// Helpers
// ============================================================================

/** Max allowed clarification rounds (enforced both client-side and server-side). */
export const MAX_CLARIFICATION_ROUNDS = 3;

const VALID_TARGETS = new Set<string>(['fields', 'goal', 'childTasks']);
const VALID_PRIORITIES = new Set<string>(['high', 'normal', 'low']);
const ALL_VALID_TYPES = new Set<string>(WORK_ITEM_TYPES);
const WORKFLOW_AI_APPLY_TYPES = new Set<WorkItemType>(['work-item']);

type AiDraftTarget = 'fields' | 'goal' | 'childTasks';

interface ApplyBaseSnapshot {
    baseUpdatedAt: string;
    checkContentVersion: boolean;
    baseContentVersion: number | null;
}

function parseTargets(
    value: unknown,
    options: { requireGoal?: boolean; disallowChildTasks?: boolean } = {},
): AiDraftTarget[] {
    const rawTargets = Array.isArray(value) ? value : ['fields', 'goal'];
    const invalidTargets = rawTargets.filter(t => typeof t !== 'string' || !VALID_TARGETS.has(t));
    if (invalidTargets.length > 0) {
        throw badRequest(`Invalid targets: ${invalidTargets.join(', ')}. Valid: fields, goal, childTasks`);
    }
    const targets = rawTargets as AiDraftTarget[];
    if (options.requireGoal && !targets.includes('goal')) {
        throw badRequest('AI draft apply requires the goal target so a new immutable plan/content version can be saved');
    }
    if (options.disallowChildTasks && targets.includes('childTasks')) {
        throw badRequest('AI draft apply supports fields and goal targets only');
    }
    return targets;
}

function currentContentVersion(item: WorkItem): number | null {
    return item.currentContentVersion ?? item.plan?.currentVersion ?? item.plan?.version ?? null;
}

function parseApplyBaseSnapshot(body: ApplyWorkItemAiDraftRequest): ApplyBaseSnapshot {
    if (typeof body.baseUpdatedAt !== 'string' || !body.baseUpdatedAt.trim()) {
        throw badRequest('baseUpdatedAt is required');
    }

    const checkContentVersion = Object.prototype.hasOwnProperty.call(body, 'baseContentVersion');
    let baseContentVersion: number | null = null;
    if (checkContentVersion) {
        if (body.baseContentVersion !== null && body.baseContentVersion !== undefined) {
            if (!Number.isInteger(body.baseContentVersion) || body.baseContentVersion <= 0) {
                throw badRequest('baseContentVersion must be a positive integer or null');
            }
            baseContentVersion = body.baseContentVersion;
        }
    }

    return {
        baseUpdatedAt: body.baseUpdatedAt.trim(),
        checkContentVersion,
        baseContentVersion,
    };
}

function assertFreshApplyBase(item: WorkItem, base: ApplyBaseSnapshot): void {
    const itemContentVersion = currentContentVersion(item);
    const contentVersionChanged = base.checkContentVersion && itemContentVersion !== base.baseContentVersion;
    if (item.updatedAt === base.baseUpdatedAt && !contentVersionChanged) return;

    throw new APIError(
        409,
        'Work item changed after AI drafting started; reload before applying the draft.',
        'WORK_ITEM_AI_DRAFT_STALE',
        {
            workItemId: item.id,
            expectedUpdatedAt: base.baseUpdatedAt,
            currentUpdatedAt: item.updatedAt,
            expectedContentVersion: base.checkContentVersion ? base.baseContentVersion : undefined,
            currentContentVersion: itemContentVersion,
        },
    );
}

function isLocalOnlyWorkflowAiApplyItem(item: WorkItem): boolean {
    const effectiveType = item.type ?? 'work-item';
    if (!WORKFLOW_AI_APPLY_TYPES.has(effectiveType)) return false;
    if (item.tracker && item.tracker.kind !== 'local-only') return false;
    return !item.githubMirror && !item.azureBoardsMirror;
}

function extractPlanContent(result: DraftResponse): string | undefined {
    const content = result.goal ?? result.workItem.plan;
    return typeof content === 'string' && content.trim() ? content : undefined;
}

function optionalTrimmedString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function resolveAiScope(
    ctx: WorkItemAiOpsContext,
    op: WorkItemOpScope,
): Promise<ResolvedWorkItemScope> {
    if (op.kind !== 'origins') {
        throw badRequest('Work Item AI authoring is origin-scoped');
    }
    if (!op.workspaceId) {
        throw badRequest('workspaceId is required for origin-scoped Work Item AI authoring routes');
    }
    return resolveWorkItemScope(ctx, 'origins', op.scopeId, op.workspaceId);
}

function clarificationCountOf(body: { clarificationCount?: number }): number {
    return typeof body.clarificationCount === 'number'
        ? Math.max(0, Math.floor(body.clarificationCount))
        : 0;
}

/** A clarification answer, refusing one past the round limit. */
function checkedClarification(result: ClarificationResponse, clarificationCount: number): ClarificationResponse {
    if (clarificationCount >= MAX_CLARIFICATION_ROUNDS - 1) {
        // Should not happen if generator respects the limit, but enforce defensively
        throw internalError('Clarification limit exceeded; generator must return a draft');
    }
    return result;
}

function requirePrompt(body: { prompt?: unknown }): void {
    if (!body.prompt || typeof body.prompt !== 'string' || !body.prompt.trim()) {
        throw badRequest('prompt is required');
    }
}

// ============================================================================
// Ops
// ============================================================================

export function createWorkItemAiOps(ctx: WorkItemAiOpsContext) {
    const { workItemStore } = ctx;
    const isWorkflowEnabled = () => ctx.getWorkflowEnabled?.() ?? false;
    const isHierarchyEnabled = () => ctx.getHierarchyEnabled?.() ?? false;
    const requireAiAuthoring = () => {
        if (!ctx.getAiAuthoringEnabled()) {
            throw forbidden('workItems.aiAuthoring feature flag is not enabled');
        }
    };

    return {
        /** Generates a draft for a new work item from a free-text prompt. */
        async draftNewItem(op: WorkItemOpScope, body: NewWorkItemAiDraftRequest): Promise<AiDraftResponse> {
            requireAiAuthoring();
            requirePrompt(body);

            const requestedType = body.type;
            if (requestedType && !ALL_VALID_TYPES.has(requestedType)) {
                throw badRequest(`Invalid work item type: ${requestedType}`);
            }

            if (requestedType && HIERARCHY_CONTAINER_TYPES.has(requestedType as WorkItemType) && !isHierarchyEnabled()) {
                throw badRequest(`Type '${requestedType}' requires the workItems.hierarchy feature flag to be enabled`);
            }

            const clarificationCount = clarificationCountOf(body);

            if (!ctx.generateNewItemDraft) {
                throw internalError('AI authoring generator is not available');
            }

            const scope = await resolveAiScope(ctx, op);

            let result: AiDraftResponse;
            try {
                result = await ctx.generateNewItemDraft({
                    workspaceId: scope.commandRepoId,
                    prompt: body.prompt.trim(),
                    type: (requestedType as WorkItemType) ?? 'work-item',
                    parentId: typeof body.parentId === 'string' ? body.parentId : undefined,
                    clarificationAnswers: Array.isArray(body.clarificationAnswers) ? body.clarificationAnswers : undefined,
                    clarificationCount,
                    hierarchyEnabled: isHierarchyEnabled(),
                });
            } catch (err) {
                throw err instanceof Error ? err : internalError('Failed to generate draft');
            }
            // Enforce clarification round limit
            return result.kind === 'clarification' ? checkedClarification(result, clarificationCount) : result;
        },

        /** Generates an improvement draft for an existing work item. */
        async draftImprovement(op: WorkItemOpScope, workItemId: string, body: ImproveWorkItemAiDraftRequest): Promise<AiDraftResponse> {
            requireAiAuthoring();
            requirePrompt(body);

            const targets = parseTargets(body.targets);
            const clarificationCount = clarificationCountOf(body);

            if (!ctx.generateImproveItemDraft) {
                throw internalError('AI authoring generator is not available');
            }

            const scope = await resolveAiScope(ctx, op);

            const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
            if (!item) {
                throw notFound('Work item');
            }

            let result: AiDraftResponse;
            try {
                result = await ctx.generateImproveItemDraft({
                    workspaceId: scope.commandRepoId,
                    workItemId,
                    title: item.title,
                    description: item.description,
                    currentPlan: item.plan?.content,
                    type: item.type,
                    prompt: body.prompt.trim(),
                    targets,
                    clarificationAnswers: Array.isArray(body.clarificationAnswers) ? body.clarificationAnswers : undefined,
                    clarificationCount,
                    hierarchyEnabled: isHierarchyEnabled(),
                });
            } catch (err) {
                throw err instanceof Error ? err : internalError('Failed to generate improvement draft');
            }
            // Enforce clarification round limit
            return result.kind === 'clarification' ? checkedClarification(result, clarificationCount) : result;
        },

        /** Generates and persists an AI draft to a saved local work-item. */
        async applyDraft(op: WorkItemOpScope, workItemId: string, body: ApplyWorkItemAiDraftRequest): Promise<ApplyWorkItemAiDraftResponse> {
            requireAiAuthoring();
            if (!isWorkflowEnabled()) {
                throw forbidden('workItems.workflow feature flag is not enabled');
            }
            requirePrompt(body);

            const targets = parseTargets(body.targets, { requireGoal: true, disallowChildTasks: true });
            const baseSnapshot = parseApplyBaseSnapshot(body);

            if (!ctx.generateImproveItemDraft) {
                throw internalError('AI authoring generator is not available');
            }
            const generateImproveItemDraft = ctx.generateImproveItemDraft;

            const scope = await resolveAiScope(ctx, op);

            try {
                const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
                if (!item) {
                    throw notFound('Work item');
                }
                if (!isLocalOnlyWorkflowAiApplyItem(item)) {
                    throw badRequest('AI draft apply is only available for local-only work-item items');
                }
                assertFreshApplyBase(item, baseSnapshot);

                const clarificationCount = clarificationCountOf(body);

                const result = await generateImproveItemDraft({
                    workspaceId: scope.commandRepoId,
                    workItemId,
                    title: item.title,
                    description: item.description,
                    currentPlan: item.plan?.content,
                    type: item.type,
                    prompt: body.prompt.trim(),
                    targets,
                    clarificationAnswers: Array.isArray(body.clarificationAnswers) ? body.clarificationAnswers : undefined,
                    clarificationCount,
                    hierarchyEnabled: isHierarchyEnabled(),
                });

                if (result.kind === 'clarification') {
                    return checkedClarification(result, clarificationCount);
                }

                const planContent = extractPlanContent(result);
                if (!planContent) {
                    throw internalError('AI draft did not include plan content to apply');
                }

                const latestItem = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
                if (!latestItem) {
                    throw notFound('Work item');
                }
                assertFreshApplyBase(latestItem, baseSnapshot);

                const versions = await workItemStore.getPlanVersions(workItemId, scope.storageRepoId);
                const previousVersion = latestItem.plan?.version;
                const latestVersion = Math.max(previousVersion ?? 0, ...versions.map(version => version.version));
                const newVersion = latestVersion + 1;
                const now = new Date().toISOString();
                const summary = optionalTrimmedString(body.summary)
                    ?? (previousVersion ? 'AI revised implementation plan' : 'AI drafted implementation plan');
                const reason = optionalTrimmedString(body.reason)
                    ?? (previousVersion ? 'AI revision' : 'AI initial draft');
                const planVersion: WorkItemPlanVersion = {
                    version: newVersion,
                    content: planContent,
                    createdAt: now,
                    resolvedBy: 'ai',
                    source: 'ai',
                    authorType: 'ai',
                    reason,
                    summary,
                };

                await workItemStore.savePlanVersion(workItemId, planVersion, scope.storageRepoId);

                const includeFields = targets.includes('fields');
                const updates: Partial<Omit<WorkItem, 'id' | 'repoId' | 'createdAt'>> = {
                    currentContentVersion: newVersion,
                    plan: {
                        version: newVersion,
                        currentVersion: newVersion,
                        content: planContent,
                        updatedAt: now,
                        resolvedBy: 'ai',
                        source: 'ai',
                        reason,
                    },
                };
                if (includeFields && typeof result.workItem.description === 'string') {
                    updates.description = result.workItem.description;
                }
                if (includeFields && result.workItem.priority && VALID_PRIORITIES.has(result.workItem.priority)) {
                    updates.priority = result.workItem.priority;
                }
                if (includeFields && Array.isArray(result.workItem.tags)) {
                    updates.tags = result.workItem.tags.filter(tag => typeof tag === 'string');
                }
                if (latestItem.status === 'created' || latestItem.status === 'drafting') {
                    updates.status = 'planning';
                }

                const updated = await workItemStore.updateWorkItem(workItemId, updates, scope.storageRepoId);
                if (!updated) {
                    throw notFound('Work item');
                }

                const change: WorkItemChange = {
                    id: crypto.randomUUID(),
                    planVersion: newVersion,
                    commits: [],
                    startedAt: now,
                    status: 'open',
                };
                workItemStore.addChange(workItemId, change, scope.storageRepoId).catch(() => { /* non-fatal */ });

                clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
                ctx.getWsServer?.()?.broadcastProcessEvent({ type: 'work-item-updated', workspaceId: scope.storageRepoId, item: updated });
                return {
                    kind: 'applied',
                    item: updated,
                    plan: planVersion,
                    version: newVersion,
                    ...(previousVersion ? { previousVersion } : {}),
                } satisfies AppliedWorkItemAiDraftResponse;
            } catch (err) {
                throw err instanceof APIError
                    ? err
                    : err instanceof Error
                        ? internalError(err.message)
                        : internalError('Failed to apply AI draft');
            }
        },
    };
}

export type WorkItemAiOps = ReturnType<typeof createWorkItemAiOps>;
