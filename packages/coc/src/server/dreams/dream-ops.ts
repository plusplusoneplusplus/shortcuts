/**
 * Dream card operations for AutomationService (ListDreamCards,
 * UpdateDreamCard, and RunAutomation on a repo's dreams automation). Errors
 * are ConnectErrors: FailedPrecondition while dreams are off or a card can't
 * make the change, NotFound for unknown cards, InvalidArgument for bad input.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { DreamStore } from './dream-store';
import type { DreamRunRequestOptions } from './dream-runner';
import {
    DREAM_CARD_STATUSES,
    DREAM_CONVERSION_ARTIFACT_TYPES,
    type DreamCard,
    type DreamCardStatus,
    type DreamConversionArtifactType,
    type DreamConversionLink,
} from './types';

export interface DreamOpsDeps {
    store: Pick<DreamStore, 'listCards' | 'approveCard' | 'dismissCard' | 'convertCard' | 'markSuperseded'>;
    /** Queues a manual dream run; answers the serialized queue task. */
    enqueueRun: (workspaceId: string, options: DreamRunRequestOptions) => Promise<Record<string, unknown>>;
    getDreamsEnabled: () => boolean | Promise<boolean>;
}

/** A card review: the status to move it to, with that status's inputs. */
export interface DreamCardReview {
    status: string;
    dedupRationale?: string;
    supersededByCardId?: string;
    conversion?: { artifactType: string; artifactId: string; artifactUrl?: string };
}

export interface DreamOps {
    listCards(workspaceId: string, options?: { includeHidden?: boolean; statuses?: string[] }): Promise<DreamCard[]>;
    review(workspaceId: string, cardId: string, review: DreamCardReview): Promise<DreamCard>;
    /** Queues a manual run with the configured dream settings; answers the queue task. */
    run(workspaceId: string): Promise<Record<string, unknown>>;
}

const invalid = (message: string): never => { throw new ConnectError(message, Code.InvalidArgument); };

/** Store errors (plain Errors) as Connect codes, the way the REST routes mapped them. */
function toConnectError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    const message = error instanceof Error ? error.message : String(error);
    if (/disabled by global config/i.test(message)) {return new ConnectError('Dreams are turned off', Code.FailedPrecondition);}
    if (/not found/i.test(message)) {return new ConnectError(message, Code.NotFound);}
    if (/not enabled for workspace|only candidate|only visible|cannot supersede|already/i.test(message)) {
        return new ConnectError(message, Code.FailedPrecondition);
    }
    return new ConnectError(message, Code.InvalidArgument);
}

function parseStatuses(values: string[] | undefined): DreamCardStatus[] | undefined {
    const statuses = (values ?? []).flatMap(raw => raw.split(',')).map(raw => raw.trim()).filter(Boolean);
    for (const status of statuses) {
        if (!(DREAM_CARD_STATUSES as readonly string[]).includes(status)) {invalid(`Invalid dream card status: ${status}`);}
    }
    return statuses.length > 0 ? [...new Set(statuses)] as DreamCardStatus[] : undefined;
}

function parseConversion(conversion: DreamCardReview['conversion']): Omit<DreamConversionLink, 'createdAt'> {
    if (!conversion) {return invalid('conversion is required to convert a card');}
    if (!DREAM_CONVERSION_ARTIFACT_TYPES.includes(conversion.artifactType as DreamConversionArtifactType)) {
        invalid(`artifactType must be one of: ${DREAM_CONVERSION_ARTIFACT_TYPES.join(', ')}`);
    }
    const artifactId = conversion.artifactId.trim();
    if (!artifactId) {invalid('artifactId is required');}
    const artifactUrl = conversion.artifactUrl?.trim();
    return {
        artifactType: conversion.artifactType as DreamConversionArtifactType,
        artifactId,
        ...(artifactUrl ? { artifactUrl } : {}),
    };
}

export function createDreamOps(deps: DreamOpsDeps): DreamOps {
    const { store } = deps;
    async function guarded<T>(workspaceId: string, op: () => Promise<T>): Promise<T> {
        if (!workspaceId) {invalid('repo_id is required');}
        if (!await deps.getDreamsEnabled()) {throw new ConnectError('Dreams are turned off (dreams.enabled)', Code.FailedPrecondition);}
        try {
            return await op();
        } catch (error) {
            throw toConnectError(error);
        }
    }

    return {
        listCards(workspaceId, options = {}) {
            return guarded(workspaceId, () => store.listCards(workspaceId, {
                ...(options.includeHidden ? { includeHidden: true } : {}),
                ...(parseStatuses(options.statuses) ? { statuses: parseStatuses(options.statuses) } : {}),
            }));
        },

        review(workspaceId, cardId, review) {
            return guarded(workspaceId, async () => {
                if (!cardId) {invalid('card id is required');}
                const dedupRationale = review.dedupRationale?.trim() || undefined;
                switch (review.status) {
                    case 'approved':
                        return store.approveCard(workspaceId, cardId);
                    case 'dismissed':
                        return store.dismissCard(workspaceId, cardId, dedupRationale ? { dedupRationale } : {});
                    case 'converted':
                        return store.convertCard(workspaceId, cardId, parseConversion(review.conversion));
                    case 'superseded': {
                        if (!dedupRationale) {invalid('dedup_rationale is required to supersede a card');}
                        const supersededByCardId = review.supersededByCardId?.trim() || undefined;
                        return store.markSuperseded(workspaceId, cardId, {
                            ...(supersededByCardId ? { supersededByCardId } : {}),
                            dedupRationale: dedupRationale!,
                        });
                    }
                    default:
                        return invalid(`status must be approved, dismissed, converted or superseded, not "${review.status}"`);
                }
            });
        },

        run(workspaceId) {
            return guarded(workspaceId, () => deps.enqueueRun(workspaceId, {}));
        },
    };
}
