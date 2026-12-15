/**
 * Provider quota fixtures in the ExtensionService.ListExtensions
 * `provider_quota` answer: one provider extension per entry, its quota on
 * `agentProvider.quota`.
 */

import { create, toJson, type MessageInitShape } from '@bufbuild/protobuf';
import { ListExtensionsResponseSchema, QuotaSnapshotSchema, type ListExtensionsResponse } from '@plusplusoneplusplus/coc-api';
import { rpcFetch } from './rpc-fetch';

export type SnapshotInit = MessageInitShape<typeof QuotaSnapshotSchema>;
export interface QuotaProviderInit { id: string; snapshots?: SnapshotInit[]; error?: string }

/** One quota window; finite (100 requests, nothing used) unless overridden. */
export function snapshot(init: SnapshotInit): SnapshotInit {
    return { entitlementRequests: 100, remainingPercentage: 1, ...init };
}

export function quotaList(providers: QuotaProviderInit[], quotaUpdatedAt = ''): ListExtensionsResponse {
    return create(ListExtensionsResponseSchema, {
        quotaUpdatedAt,
        extensions: providers.map(p => ({
            id: `provider:${p.id}`,
            name: p.id,
            agentProvider: { quota: { snapshots: p.snapshots ?? [], error: p.error ?? '' } },
        })),
    });
}

/**
 * Client `options` whose fetch answers ListExtensions with `answer(refresh)`
 * (a quotaList, or a rejection); other calls go to the global fetch.
 */
export function quotaOptions(answer: (refresh: boolean) => ListExtensionsResponse | Promise<ListExtensionsResponse>) {
    return {
        baseUrl: '', apiBasePath: '/api',
        fetch: rpcFetch({
            'ExtensionService/ListExtensions': async req => toJson(ListExtensionsResponseSchema, await answer(req.refresh === true)),
        }, (url, init) => globalThis.fetch(url, init)),
    };
}
