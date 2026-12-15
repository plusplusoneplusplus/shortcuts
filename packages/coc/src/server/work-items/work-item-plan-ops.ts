/**
 * Plan versioning and AI-assisted refinement for work items, called by
 * WorkItemService: read the current plan, save a new version, list / read /
 * compare / restore versions, and refine with AI.
 */

import * as crypto from 'crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { notFound, badRequest, forbidden } from '../errors';
import {
    resolveWorkItemScope,
    type ResolvedWorkItemScope,
    type WorkItemOpScope,
} from './work-item-scope';
import type {
    WorkItem,
    WorkItemStore,
    WorkItemContentVersionSource,
    WorkItemPlanVersion,
    WorkItemPlanVersionDiffChunk,
    WorkItemChange,
} from './types';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { clearWorkItemResponseCacheForWorkspace } from './work-item-response-cache';

export interface WorkItemPlanOpsContext {
    workItemStore: WorkItemStore;
    processStore?: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>;
    getWsServer?: () => ProcessWebSocketServer;
    /** Returns true when the durable Work Items/Goals workflow flag is enabled. */
    getWorkflowEnabled?: () => boolean;
    /** Optional AI invoker for plan refinement. If not provided, refinement is unavailable. */
    refineWithAI?: (currentPlan: string, description: string, title: string, instructions?: string) => Promise<string>;
}

const WORKFLOW_VERSION_TYPES = new Set(['work-item', 'goal']);

function isLocalOnlyWorkItemOrGoal(item: WorkItem): boolean {
    const effectiveType = item.type ?? 'work-item';
    if (!WORKFLOW_VERSION_TYPES.has(effectiveType)) return false;
    if (item.tracker && item.tracker.kind !== 'local-only') return false;
    return !item.githubMirror && !item.azureBoardsMirror;
}

function parseVersionSource(value: unknown, fallback: WorkItemContentVersionSource): WorkItemContentVersionSource {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function compareLines(baseContent: string, targetContent: string): WorkItemPlanVersionDiffChunk[] {
    const base = baseContent.split('\n');
    const target = targetContent.split('\n');
    const table = Array.from({ length: base.length + 1 }, () => Array<number>(target.length + 1).fill(0));
    for (let i = base.length - 1; i >= 0; i--) {
        for (let j = target.length - 1; j >= 0; j--) {
            table[i][j] = base[i] === target[j]
                ? table[i + 1][j + 1] + 1
                : Math.max(table[i + 1][j], table[i][j + 1]);
        }
    }

    const entries: Array<{ type: WorkItemPlanVersionDiffChunk['type']; line: string }> = [];
    let i = 0;
    let j = 0;
    while (i < base.length && j < target.length) {
        if (base[i] === target[j]) {
            entries.push({ type: 'equal', line: base[i++] });
            j++;
        } else if (table[i + 1][j] >= table[i][j + 1]) {
            entries.push({ type: 'removed', line: base[i++] });
        } else {
            entries.push({ type: 'added', line: target[j++] });
        }
    }
    while (i < base.length) entries.push({ type: 'removed', line: base[i++] });
    while (j < target.length) entries.push({ type: 'added', line: target[j++] });

    const chunks: WorkItemPlanVersionDiffChunk[] = [];
    for (const entry of entries) {
        const last = chunks[chunks.length - 1];
        if (last?.type === entry.type) {
            last.lines.push(entry.line);
        } else {
            chunks.push({ type: entry.type, lines: [entry.line] });
        }
    }
    return chunks;
}

function parsePositiveVersion(value: string | undefined, field: string): number {
    const version = value ? Number(value) : NaN;
    if (!Number.isInteger(version) || version <= 0) {
        throw badRequest(`${field} must be a positive integer version`);
    }
    return version;
}

async function resolvePlanScope(
    ctx: WorkItemPlanOpsContext,
    op: WorkItemOpScope,
): Promise<ResolvedWorkItemScope> {
    const { kind, scopeId, workspaceId } = op;
    if (ctx.processStore) {
        return resolveWorkItemScope(
            { processStore: ctx.processStore as ProcessStore },
            kind,
            scopeId,
            workspaceId,
        );
    }

    return {
        kind,
        scopeId,
        storageRepoId: scopeId,
        commandRepoId: workspaceId ?? scopeId,
        workspaceId: kind === 'workspaces' ? scopeId : workspaceId,
    };
}

async function getPlanItem(
    workItemStore: WorkItemStore,
    workItemId: string,
    scope: ResolvedWorkItemScope,
): Promise<WorkItem> {
    const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
    if (!item) {
        throw notFound('Work item');
    }
    return item;
}

function invalidateAndBroadcastPlanUpdate(
    scope: ResolvedWorkItemScope,
    getWsServer: WorkItemPlanOpsContext['getWsServer'],
    item: WorkItem,
): void {
    clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
    getWsServer?.()?.broadcastProcessEvent({
        type: 'work-item-updated',
        workspaceId: scope.storageRepoId,
        item,
    });
}

/** Free-form JSON body of a plan write. */
export type WorkItemPlanBody = Record<string, any>;

export function createWorkItemPlanOps(ctx: WorkItemPlanOpsContext) {
    const { workItemStore, getWsServer, refineWithAI } = ctx;
    const isWorkflowEnabled = () => ctx.getWorkflowEnabled?.() ?? false;
    const requireWorkflow = () => {
        if (!isWorkflowEnabled()) {
            throw forbidden('workItems.workflow feature flag is not enabled');
        }
    };

    return {
        /** The current plan and how many versions it has. */
        async getPlan(op: WorkItemOpScope, workItemId: string) {
            const scope = await resolvePlanScope(ctx, op);
            const item = await getPlanItem(workItemStore, workItemId, scope);
            if (!item.plan) {
                return { plan: null, versions: 0 };
            }
            const versions = await workItemStore.getPlanVersions(workItemId, scope.storageRepoId);
            return { plan: item.plan, versions: versions.length };
        },

        /** Saves `content` as the next plan version and opens a Change for it. */
        async updatePlan(op: WorkItemOpScope, workItemId: string, body: WorkItemPlanBody) {
            if (typeof body.content !== 'string' || !body.content.trim()) {
                throw badRequest('Missing required field: content');
            }

            const scope = await resolvePlanScope(ctx, op);
            const item = await getPlanItem(workItemStore, workItemId, scope);

            const now = new Date().toISOString();
            const newVersion = (item.plan?.version ?? 0) + 1;

            const planVersion: WorkItemPlanVersion = {
                version: newVersion,
                content: body.content,
                createdAt: now,
                resolvedBy: body.resolvedBy || 'user',
                source: parseVersionSource(body.source, body.resolvedBy === 'ai' ? 'ai' : 'user'),
                authorType: parseVersionSource(body.authorType, body.resolvedBy === 'ai' ? 'ai' : 'user'),
                reason: typeof body.reason === 'string' ? body.reason : undefined,
                summary: body.summary,
            };

            await workItemStore.savePlanVersion(workItemId, planVersion, scope.storageRepoId);
            const updated = await workItemStore.updateWorkItem(workItemId, {
                currentContentVersion: newVersion,
                plan: {
                    version: newVersion,
                    currentVersion: newVersion,
                    content: body.content,
                    updatedAt: now,
                    resolvedBy: body.resolvedBy || 'user',
                    source: planVersion.source,
                    reason: planVersion.reason,
                },
            }, scope.storageRepoId);
            if (updated) {
                invalidateAndBroadcastPlanUpdate(scope, getWsServer, updated);
            }

            // Open a new Change entry linked to this plan version (fire-and-forget)
            const change: WorkItemChange = {
                id: crypto.randomUUID(),
                planVersion: newVersion,
                commits: [],
                startedAt: now,
                status: 'open',
            };
            workItemStore.addChange(workItemId, change, scope.storageRepoId).catch(() => { /* non-fatal */ });

            return { plan: planVersion, version: newVersion };
        },

        async listPlanVersions(op: WorkItemOpScope, workItemId: string): Promise<WorkItemPlanVersion[]> {
            const scope = await resolvePlanScope(ctx, op);
            await getPlanItem(workItemStore, workItemId, scope);
            return workItemStore.getPlanVersions(workItemId, scope.storageRepoId);
        },

        /** Compares two immutable versions (`base` and `target` are version numbers). */
        async comparePlanVersions(op: WorkItemOpScope, workItemId: string, query: { base?: string; target?: string }) {
            requireWorkflow();
            const scope = await resolvePlanScope(ctx, op);
            const item = await getPlanItem(workItemStore, workItemId, scope);
            if (!isLocalOnlyWorkItemOrGoal(item)) {
                throw badRequest('Version compare is only available for local-only work-item and goal items');
            }

            const baseVersion = parsePositiveVersion(query.base, 'base');
            const targetVersion = parsePositiveVersion(query.target, 'target');

            const base = await workItemStore.getPlanVersion(workItemId, baseVersion, scope.storageRepoId);
            if (!base) {
                throw notFound(`Plan version ${baseVersion}`);
            }
            const target = await workItemStore.getPlanVersion(workItemId, targetVersion, scope.storageRepoId);
            if (!target) {
                throw notFound(`Plan version ${targetVersion}`);
            }

            return {
                base,
                target,
                diff: compareLines(base.content, target.content),
            };
        },

        async getPlanVersion(op: WorkItemOpScope, workItemId: string, version: number): Promise<WorkItemPlanVersion> {
            const scope = await resolvePlanScope(ctx, op);
            await getPlanItem(workItemStore, workItemId, scope);
            const planVersion = await workItemStore.getPlanVersion(workItemId, version, scope.storageRepoId);
            if (!planVersion) {
                throw notFound(`Plan version ${version}`);
            }
            return planVersion;
        },

        /** Restores a version by saving its content as a new current version. */
        async restorePlanVersion(op: WorkItemOpScope, workItemId: string, restoreVersion: number, body: WorkItemPlanBody = {}) {
            requireWorkflow();
            const scope = await resolvePlanScope(ctx, op);
            const item = await getPlanItem(workItemStore, workItemId, scope);
            if (!isLocalOnlyWorkItemOrGoal(item)) {
                throw badRequest('Version restore is only available for local-only work-item and goal items');
            }

            const restored = await workItemStore.getPlanVersion(workItemId, restoreVersion, scope.storageRepoId);
            if (!restored) {
                throw notFound(`Plan version ${restoreVersion}`);
            }

            const versions = await workItemStore.getPlanVersions(workItemId, scope.storageRepoId);
            const latestVersion = Math.max(item.plan?.version ?? 0, ...versions.map(version => version.version));
            const now = new Date().toISOString();
            const newVersion = latestVersion + 1;
            const reason = typeof body.reason === 'string' && body.reason.trim()
                ? body.reason.trim()
                : `Restored version ${restoreVersion}`;
            const summary = typeof body.summary === 'string' && body.summary.trim()
                ? body.summary.trim()
                : reason;
            const planVersion: WorkItemPlanVersion = {
                version: newVersion,
                content: restored.content,
                createdAt: now,
                resolvedBy: 'user',
                source: 'user',
                authorType: 'user',
                reason,
                restoredFromVersion: restoreVersion,
                summary,
            };

            await workItemStore.savePlanVersion(workItemId, planVersion, scope.storageRepoId);
            const updated = await workItemStore.updateWorkItem(workItemId, {
                currentContentVersion: newVersion,
                plan: {
                    version: newVersion,
                    currentVersion: newVersion,
                    content: restored.content,
                    updatedAt: now,
                    resolvedBy: 'user',
                    source: 'user',
                    reason,
                    restoredFromVersion: restoreVersion,
                },
            }, scope.storageRepoId);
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

            invalidateAndBroadcastPlanUpdate(scope, getWsServer, updated);
            return { plan: planVersion, version: newVersion, restoredFromVersion: restoreVersion };
        },

        /** AI-assisted refinement of the current plan (`instructions` optional). */
        async refinePlan(op: WorkItemOpScope, workItemId: string, body: WorkItemPlanBody = {}) {
            if (!refineWithAI) {
                throw badRequest('AI refinement is not available');
            }

            const scope = await resolvePlanScope(ctx, op);
            const item = await getPlanItem(workItemStore, workItemId, scope);
            if (!item.plan?.content) {
                throw badRequest('Work item has no plan to refine');
            }

            const refinedContent = await refineWithAI(
                item.plan.content,
                item.description,
                item.title,
                body.instructions || undefined,
            );

            const now = new Date().toISOString();
            const newVersion = item.plan.version + 1;

            const planVersion: WorkItemPlanVersion = {
                version: newVersion,
                content: refinedContent,
                createdAt: now,
                resolvedBy: 'ai',
                source: 'ai',
                authorType: 'ai',
                reason: body.instructions || 'AI-refined plan',
                summary: body.summary || (body.instructions ? `AI resolved: ${String(body.instructions).slice(0, 80)}` : 'AI-refined plan'),
            };

            await workItemStore.savePlanVersion(workItemId, planVersion, scope.storageRepoId);
            const updated = await workItemStore.updateWorkItem(workItemId, {
                currentContentVersion: newVersion,
                plan: {
                    version: newVersion,
                    currentVersion: newVersion,
                    content: refinedContent,
                    updatedAt: now,
                    resolvedBy: 'ai',
                    source: 'ai',
                    reason: planVersion.reason,
                },
            }, scope.storageRepoId);
            if (updated) {
                invalidateAndBroadcastPlanUpdate(scope, getWsServer, updated);
            }

            // Open a new Change for the refined plan version (fire-and-forget)
            const refineChange: WorkItemChange = {
                id: crypto.randomUUID(),
                planVersion: newVersion,
                commits: [],
                startedAt: now,
                status: 'open',
            };
            workItemStore.addChange(workItemId, refineChange, scope.storageRepoId).catch(() => { /* non-fatal */ });

            return {
                plan: planVersion,
                version: newVersion,
                previousVersion: item.plan.version,
            };
        },
    };
}

export type WorkItemPlanOps = ReturnType<typeof createWorkItemPlanOps>;
