/**
 * AutomationService's dreams part: ListDreamCards, UpdateDreamCard, and the
 * per-repo dreams automation id RunAutomation accepts to queue a dream run.
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AutomationRunSchema, AutomationRunStatus, AutomationSchema, DreamCardSchema, encodeAutomationId,
    type DreamCard as DreamCardMessage, type ListDreamCardsRequest, type ListDreamCardsResponseSchema,
    type RunAutomationResponseSchema, type UpdateDreamCardRequest, type UpdateDreamCardResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import type { DreamOps } from '../dreams/dream-ops';
import type { DreamCard } from '@plusplusoneplusplus/coc-native';

/** The schedule id half of a repo's dreams automation id. */
export const DREAMS_AUTOMATION_KEY = 'dreams';

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

export function toDreamCardMessage(card: DreamCard): DreamCardMessage {
    return create(DreamCardSchema, {
        id: card.id,
        repoId: card.workspaceId,
        runId: card.runId ?? '',
        category: card.category,
        status: card.status,
        sourceRanges: card.sourceRanges.map(r => ({ chatId: r.processId, startTurnIndex: r.startTurnIndex, endTurnIndex: r.endTurnIndex })),
        observedPattern: card.observedPattern,
        whyItMatters: card.whyItMatters,
        recommendation: card.recommendation,
        expectedImpact: card.expectedImpact,
        confidence: card.confidence,
        dedupFingerprint: card.dedupFingerprint,
        notAlreadyCoveredRationale: card.notAlreadyCoveredRationale,
        criticRationale: card.criticRationale ?? '',
        dedupRationale: card.dedupRationale ?? '',
        supersededByCardId: card.supersededByCardId ?? '',
        conversion: card.conversion ? {
            artifactType: card.conversion.artifactType,
            artifactId: card.conversion.artifactId,
            artifactUrl: card.conversion.artifactUrl ?? '',
            createdAt: ts(card.conversion.createdAt),
        } : undefined,
        createdAt: ts(card.createdAt),
        updatedAt: ts(card.updatedAt),
        visibleAt: ts(card.visibleAt),
        approvedAt: ts(card.approvedAt),
        dismissedAt: ts(card.dismissedAt),
        convertedAt: ts(card.convertedAt),
        supersededAt: ts(card.supersededAt),
    });
}

export function createDreamAutomations(dreams: DreamOps | undefined) {
    const ops = (): DreamOps => {
        if (!dreams) {throw new ConnectError('dreams are not available on this server', Code.Unimplemented);}
        return dreams;
    };
    return {
        async listDreamCards(req: ListDreamCardsRequest): Promise<MessageInitShape<typeof ListDreamCardsResponseSchema>> {
            const cards = await ops().listCards(req.repoId, { includeHidden: req.includeHidden, statuses: req.statuses });
            return { cards: cards.map(toDreamCardMessage), automationId: encodeAutomationId(req.repoId, DREAMS_AUTOMATION_KEY) };
        },

        async updateDreamCard(req: UpdateDreamCardRequest): Promise<MessageInitShape<typeof UpdateDreamCardResponseSchema>> {
            const card = req.card;
            if (!card?.id || !card.repoId) {throw new ConnectError('card.id and card.repo_id are required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length !== 1 || paths[0] !== 'status') {throw new ConnectError('update_mask must be ["status"]', Code.InvalidArgument);}
            const updated = await ops().review(card.repoId, card.id, {
                status: card.status,
                dedupRationale: card.dedupRationale,
                supersededByCardId: card.supersededByCardId,
                ...(card.conversion ? { conversion: card.conversion } : {}),
            });
            return { card: toDreamCardMessage(updated) };
        },

        /** RunAutomation on a repo's dreams automation: queues a manual dream run. */
        async run(workspaceId: string): Promise<MessageInitShape<typeof RunAutomationResponseSchema>> {
            const task = await ops().run(workspaceId);
            const taskId = typeof task.id === 'string' ? task.id : '';
            return {
                automation: create(AutomationSchema, { id: encodeAutomationId(workspaceId, DREAMS_AUTOMATION_KEY), name: 'Dreams', repoId: workspaceId, running: true }),
                run: create(AutomationRunSchema, { id: taskId, taskId, status: AutomationRunStatus.RUNNING, trigger: 'manual', startedAt: timestampFromDate(new Date()) }),
            };
        },
    };
}
