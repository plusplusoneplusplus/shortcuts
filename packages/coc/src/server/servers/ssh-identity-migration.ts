import { THREAD_RESULT_PREFIX, THREAD_RESULT_RECEIPT_PREFIX, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { SshRemoteServer } from './remote-server-types';

// Before SSH forwarding failures could be mistaken for an existing connection.
const FORWARD_FAILURE_REGRESSION_AT = Date.parse('2026-12-22T06:39:51Z');
const RECEIPT = new RegExp(`^${THREAD_RESULT_RECEIPT_PREFIX}[0-9a-f]{64}$`);

interface ThreadLink {
    id: string;
    serverId: string;
    projectId: string;
    parentProcessId?: string;
    workspaceId: string;
    processId?: string;
}

interface ResultThread {
    threadId?: unknown;
    workspaceId?: unknown;
    processId?: unknown;
    serverIdentity?: unknown;
}

/** Recover only server-written reports for a still-matching registered thread. */
export function legacySshIdentities(db: NativeDatabase, servers: SshRemoteServer[]): Map<string, string> {
    const wanted = new Map(servers.filter(server => !server.expectedIdentity).map(server => [server.id, server]));
    if (!wanted.size) return new Map();
    const links = db.prepare("SELECT json FROM documents WHERE collection = 'remote-project-chats'")
        .all<{ json: string }>().map(row => JSON.parse(row.json) as ThreadLink)
        .filter(link => wanted.has(link.serverId) && link.parentProcessId);
    const byParent = new Map<string, Map<string, ThreadLink>>();
    for (const link of links) {
        const key = `${link.projectId}\0${link.parentProcessId}`;
        const group = byParent.get(key) ?? new Map<string, ThreadLink>();
        group.set(link.id, link);
        byParent.set(key, group);
    }

    const observations = new Map<string, { identities: Set<string>; historical: Set<string> }>();
    const turns = db.prepare(`
        SELECT t.content, t.relay_request_id AS receipt, t.timestamp
        FROM conversation_turns t JOIN processes p ON p.id = t.process_id
        WHERE p.workspace_id = ? AND t.process_id = ? AND t.role = 'user'
          AND t.relay_request_id LIKE 'thread-report-%' AND t.content LIKE ?
    `);
    for (const [key, group] of byParent) {
        const [projectId, parentId] = key.split('\0');
        for (const row of turns.all<{ content: string; receipt: string; timestamp: string }>(projectId, parentId, `%${THREAD_RESULT_PREFIX}%`)) {
            if (!RECEIPT.test(row.receipt)) continue;
            const at = Date.parse(row.timestamp);
            if (!Number.isFinite(at)) continue;
            let payload: { thread?: ResultThread; results?: Array<{ thread?: ResultThread }> };
            try {
                payload = JSON.parse(row.content.slice(row.content.indexOf(THREAD_RESULT_PREFIX) + THREAD_RESULT_PREFIX.length));
            } catch {
                continue;
            }
            if (!payload || typeof payload !== 'object') continue;
            const results = Array.isArray(payload.results) ? payload.results : [payload];
            for (const result of results) {
                const thread = result?.thread;
                if (!thread || typeof thread.threadId !== 'string' || typeof thread.serverIdentity !== 'string'
                    || !thread.serverIdentity.trim()) continue;
                const link = group.get(thread.threadId);
                if (!link) continue;
                const server = wanted.get(link.serverId)!;
                const found = observations.get(server.id) ?? { identities: new Set<string>(), historical: new Set<string>() };
                found.identities.add(thread.serverIdentity);
                if (at >= server.updatedAt && at < FORWARD_FAILURE_REGRESSION_AT
                    && typeof link.processId === 'string' && thread.workspaceId === link.workspaceId && thread.processId === link.processId) {
                    found.historical.add(thread.serverIdentity);
                }
                observations.set(server.id, found);
            }
        }
    }
    const identities = new Map<string, string>();
    for (const [id, found] of observations) {
        if (found.identities.size === 1 && found.historical.size === 1) identities.set(id, [...found.identities][0]);
    }
    return identities;
}
