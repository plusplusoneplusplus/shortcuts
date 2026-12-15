/**
 * Dream cards over AutomationService (ListDreamCards, UpdateDreamCard, and
 * RunAutomation on the repo's dreams automation), aimed at the same server
 * (and through the same fetch) as the clone-aware `CocClient` the caller
 * holds. Answers in the REST-era dream shapes so the Dreams panel keeps its
 * types.
 */

import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { AutomationService, type DreamCard as DreamCardMessage, type DreamCardSchema } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { ConvertDreamCardRequest, DismissDreamCardRequest, DreamCard, DreamRunResponse, ListDreamCardsOptions, SupersedeDreamCardRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface DreamsApi {
    listCards(workspaceId: string, options?: ListDreamCardsOptions): Promise<DreamCard[]>;
    runNow(workspaceId: string): Promise<DreamRunResponse>;
    approve(workspaceId: string, cardId: string): Promise<DreamCard>;
    dismiss(workspaceId: string, cardId: string, request?: DismissDreamCardRequest): Promise<DreamCard>;
    convert(workspaceId: string, cardId: string, request: ConvertDreamCardRequest): Promise<DreamCard>;
    markSuperseded(workspaceId: string, cardId: string, request: SupersedeDreamCardRequest): Promise<DreamCard>;
}

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : undefined);
const opt = <K extends string>(key: K, value: string | undefined) => (value ? { [key]: value } as Record<K, string> : {});

export function toDreamCard(m: DreamCardMessage): DreamCard {
    return {
        id: m.id,
        workspaceId: m.repoId,
        ...opt('runId', m.runId),
        category: m.category as DreamCard['category'],
        status: m.status as DreamCard['status'],
        sourceRanges: m.sourceRanges.map(r => ({ processId: r.chatId, startTurnIndex: r.startTurnIndex, endTurnIndex: r.endTurnIndex })),
        observedPattern: m.observedPattern,
        whyItMatters: m.whyItMatters,
        recommendation: m.recommendation,
        expectedImpact: m.expectedImpact,
        confidence: m.confidence,
        dedupFingerprint: m.dedupFingerprint,
        notAlreadyCoveredRationale: m.notAlreadyCoveredRationale,
        ...opt('criticRationale', m.criticRationale),
        ...opt('dedupRationale', m.dedupRationale),
        ...opt('supersededByCardId', m.supersededByCardId),
        ...(m.conversion ? {
            conversion: {
                artifactType: m.conversion.artifactType as NonNullable<DreamCard['conversion']>['artifactType'],
                artifactId: m.conversion.artifactId,
                ...opt('artifactUrl', m.conversion.artifactUrl),
                createdAt: iso(m.conversion.createdAt) ?? '',
            },
        } : {}),
        createdAt: iso(m.createdAt) ?? '',
        updatedAt: iso(m.updatedAt) ?? '',
        ...opt('visibleAt', iso(m.visibleAt)),
        ...opt('approvedAt', iso(m.approvedAt)),
        ...opt('dismissedAt', iso(m.dismissedAt)),
        ...opt('convertedAt', iso(m.convertedAt)),
        ...opt('supersededAt', iso(m.supersededAt)),
    };
}

export function dreamsApi(client: Pick<CocClient, 'options'>): DreamsApi {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const rpc = createRpcClient(AutomationService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
    const review = async (card: MessageInitShape<typeof DreamCardSchema>) =>
        toDreamCard((await rpc.updateDreamCard({ card, updateMask: { paths: ['status'] } })).card!);
    const statusesOf = (s: ListDreamCardsOptions['statuses']) => (s === undefined ? [] : Array.isArray(s) ? s : [s]);

    return {
        async listCards(workspaceId, options = {}) {
            const res = await rpc.listDreamCards({ repoId: workspaceId, includeHidden: options.includeHidden === true, statuses: statusesOf(options.statuses) });
            return res.cards.map(toDreamCard);
        },
        async runNow(workspaceId) {
            const { automationId } = await rpc.listDreamCards({ repoId: workspaceId, statuses: ['visible'] });
            const { run } = await rpc.runAutomation({ id: automationId });
            const id = run?.taskId || run?.id || '';
            return { task: { id, type: 'dream-run', status: 'queued', displayName: 'Dream Run: Manual', payload: { kind: 'dream-run', workspaceId, trigger: 'manual' } } } as unknown as DreamRunResponse;
        },
        approve: (workspaceId, cardId) => review({ id: cardId, repoId: workspaceId, status: 'approved' }),
        dismiss: (workspaceId, cardId, request = {}) => review({ id: cardId, repoId: workspaceId, status: 'dismissed', dedupRationale: request.dedupRationale ?? '' }),
        convert: (workspaceId, cardId, request) => review({
            id: cardId, repoId: workspaceId, status: 'converted',
            conversion: { artifactType: request.artifactType, artifactId: request.artifactId, artifactUrl: request.artifactUrl ?? '' },
        }),
        markSuperseded: (workspaceId, cardId, request) => review({
            id: cardId, repoId: workspaceId, status: 'superseded', dedupRationale: request.dedupRationale, supersededByCardId: request.supersededByCardId ?? '',
        }),
    };
}
