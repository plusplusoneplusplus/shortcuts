import type { PendingMcpOAuth } from '@plusplusoneplusplus/coc-native';
import type { PendingSignIns } from '../../src/server/mcp-oauth/pending-sign-ins';

/** The waiting MCP sign-ins as coc-server keeps them, in memory and answered at once. */
export type SignIns = PendingSignIns & {
    addPending(...input: Parameters<PendingSignIns['addPending']>): PendingMcpOAuth;
    getPending(id: string): PendingMcpOAuth | undefined;
    listPending(...filter: Parameters<PendingSignIns['listPending']>): PendingMcpOAuth[];
    resolve(...change: Parameters<PendingSignIns['resolve']>): PendingMcpOAuth | undefined;
    remove(id: string): boolean;
};

export function createSignIns(): SignIns {
    const entries = new Map<string, PendingMcpOAuth>();
    const copy = (entry: PendingMcpOAuth | undefined) => entry && { ...entry };
    return {
        addPending({ requestId, ...input }) {
            const now = Date.now();
            const entry: PendingMcpOAuth = { id: requestId, ...input, status: 'pending', createdAt: now, updatedAt: now };
            entries.set(requestId, entry);
            return { ...entry };
        },
        getPending: id => copy(entries.get(id)),
        listPending: (filter = {}) => [...entries.values()].map(entry => ({ ...entry })).filter(entry =>
            (!filter.status || entry.status === filter.status)
            && (!filter.processId || entry.processId === filter.processId)
            && (!filter.workspaceId || entry.workspaceId === filter.workspaceId)),
        resolve(id, status, error) {
            const entry = entries.get(id);
            if (entry) {Object.assign(entry, { status, updatedAt: Date.now(), error: status === 'failed' ? error : undefined });}
            return copy(entry);
        },
        remove: id => entries.delete(id),
        clear: () => entries.clear(),
    };
}
