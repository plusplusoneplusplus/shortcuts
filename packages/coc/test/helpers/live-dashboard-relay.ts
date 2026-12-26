import { randomUUID } from 'node:crypto';
import { LiveRelay, loadNativeLiveRelays, type RelayClient } from '@plusplusoneplusplus/coc-native';
import type { DashboardChatQuery, DashboardChatSearchResult, DashboardVisibleWorkspace } from '@plusplusoneplusplus/coc-shared/coc';

export type DashboardDiscoveryClient = RelayClient;

/**
 * The rules of the dashboard relay in coc-native, for suites that try them in
 * this process. coc-server gives them its own sockets
 * (`rust/server/src/page_sockets.rs`).
 */
export class DashboardDiscoveryRelay extends LiveRelay {
    constructor() { super(new (loadNativeLiveRelays().NativeDashboardRelay)()); }

    advertise(client: DashboardDiscoveryClient, workspaceId: unknown, revision: unknown, focused: unknown): void {
        this.run({ op: 'advertise', workspaceId, revision, focused }, client);
    }

    disconnect(client: DashboardDiscoveryClient): void { this.close(client); }

    reply(client: DashboardDiscoveryClient, reply: unknown, kind: 'workspaces' | 'chats' = 'workspaces'): void {
        this.run({ op: 'reply', reply, kind }, client);
    }

    listWorkspaces(workspaceId: string, signal?: AbortSignal): Promise<DashboardVisibleWorkspace[]> {
        return this.question(workspaceId, undefined, signal);
    }

    searchChats(workspaceId: string, query: DashboardChatQuery, signal?: AbortSignal): Promise<DashboardChatSearchResult> {
        return this.question(workspaceId, query ?? null, signal);
    }

    protected question<T>(workspaceId: string, query: DashboardChatQuery | null | undefined, signal?: AbortSignal): Promise<T> {
        if (signal?.aborted) return Promise.reject(signal.reason);
        const id = randomUUID();
        return this.call({ op: 'ask', id, workspaceId, query }, 10_000, signal, () => ({ op: 'abort', id }));
    }
}
