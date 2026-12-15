/**
 * Client `options` whose fetch answers AutomationService's dream card calls
 * from REST-era fakes (`listCards`, `runNow`, `approve`, `dismiss`, `convert`,
 * `markSuperseded`, each called as `(workspaceId, cardId?, request?)`),
 * turning their cards into proto JSON (`repoId`, source ranges by `chatId`).
 * Other calls go to the global fetch.
 */

import { rpcFetch } from './rpc-fetch';

type Fake = (...args: any[]) => unknown;
export interface DreamFakes {
    listCards?: Fake; runNow?: Fake; approve?: Fake; dismiss?: Fake; convert?: Fake; markSuperseded?: Fake;
}

type RestCard = { workspaceId?: string; sourceRanges?: { processId: string; startTurnIndex: number; endTurnIndex: number }[] } & Record<string, unknown>;

/** A REST-era dream card as AutomationService's proto JSON. */
export function dreamCardJson(card: RestCard | undefined): Record<string, unknown> | undefined {
    if (!card) {return undefined;}
    const { workspaceId, sourceRanges, ...rest } = card;
    return {
        ...rest,
        repoId: workspaceId,
        sourceRanges: (sourceRanges ?? []).map(r => ({ chatId: r.processId, startTurnIndex: r.startTurnIndex, endTurnIndex: r.endTurnIndex })),
    };
}

const AUTOMATION_PREFIX = 'dreams-automation:';

export function dreamsOptions(fakes: DreamFakes) {
    return {
        baseUrl: '', apiBasePath: '/api',
        fetch: rpcFetch({
            'AutomationService/ListDreamCards': async req => {
                const options = {
                    ...(req.includeHidden ? { includeHidden: true } : {}),
                    ...(req.statuses?.length ? { statuses: req.statuses } : {}),
                };
                const cards = ((await fakes.listCards?.(req.repoId, options)) ?? []) as RestCard[];
                return { cards: cards.map(dreamCardJson), automationId: `${AUTOMATION_PREFIX}${req.repoId}` };
            },
            'AutomationService/RunAutomation': async req => {
                const answer = await fakes.runNow?.(String(req.id).slice(AUTOMATION_PREFIX.length)) as { task?: { id: string; processId?: string } } | undefined;
                const id = answer?.task?.id ?? '';
                return { run: { id, taskId: id, trigger: 'manual', status: 'AUTOMATION_RUN_STATUS_RUNNING', ...(answer?.task?.processId ? { chatId: answer.task.processId } : {}) } };
            },
            'AutomationService/UpdateDreamCard': async req => {
                const c = req.card ?? {};
                const opt = (key: string, value: unknown) => (value ? { [key]: value } : {});
                let card: unknown;
                switch (c.status) {
                    case 'approved': card = await fakes.approve?.(c.repoId, c.id); break;
                    case 'dismissed': card = await fakes.dismiss?.(c.repoId, c.id, { ...opt('dedupRationale', c.dedupRationale) }); break;
                    case 'converted': card = await fakes.convert?.(c.repoId, c.id, {
                        artifactType: c.conversion?.artifactType, artifactId: c.conversion?.artifactId, ...opt('artifactUrl', c.conversion?.artifactUrl),
                    }); break;
                    case 'superseded': card = await fakes.markSuperseded?.(c.repoId, c.id, {
                        dedupRationale: c.dedupRationale, ...opt('supersededByCardId', c.supersededByCardId),
                    }); break;
                    default: throw new Error(`unexpected dream card status ${c.status}`);
                }
                return { card: dreamCardJson(card as RestCard | undefined) };
            },
        }, (url, init) => fetch(url, init)),
    };
}
