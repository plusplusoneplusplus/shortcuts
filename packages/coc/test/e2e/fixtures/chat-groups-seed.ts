/**
 * Extends the base `seed.ts` helpers with the grouped-row kinds the chat list
 * renders — Ralph sessions and spawned sub-conversation trees — plus plain
 * interleaved chats. These fixtures back the
 * range-selection e2e suite (chat-list-range-selection.spec.ts).
 *
 * Grouping keys (see the SPA grouping modules under
 * packages/coc-dashboard/src/react/features/chat/):
 *   - Ralph:      process `metadata.ralph.{sessionId,phase,currentIteration}`.
 *   - Spawned:    plain chats linked by `parentProcessId` (same path as
 *                 nested-spawn-tree.spec.ts).
 *
 * The Ralph feature flag defaults off and the shared E2E server config keeps
 * it off, so callers must first
 * `enableGroupFeatures()` (a live PUT /api/admin/config) before loading the SPA.
 * The spawned-tree view is default-on and needs no flag.
 */

import { request, seedProcess } from './seed';

/** Deterministic ISO timestamp `offsetMinutes` after a fixed base instant. */
const BASE_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
export function seededIso(offsetMinutes: number): string {
    return new Date(BASE_MS + offsetMinutes * 60_000).toISOString();
}

/**
 * Enable the Ralph group toggle via the live admin config API. It is a
 * `runtime: 'live'` flag, so the change is picked up by
 * the SPA's next GET /api/config/runtime — call this BEFORE `page.goto`.
 */
export async function enableGroupFeatures(baseURL: string): Promise<void> {
    const res = await request(`${baseURL}/api/admin/config`, {
        method: 'PUT',
        body: JSON.stringify({
            'ralph.enabled': true,
        }),
    });
    if (res.status !== 200) {
        throw new Error(`Failed to enable group features: ${res.status} ${res.body}`);
    }
}

/** Seed one plain completed chat scoped to a workspace. Returns its id. */
export async function seedPlainChat(
    baseURL: string,
    wsId: string,
    id: string,
    offsetMinutes: number,
    promptPreview?: string,
): Promise<string> {
    return seedPlainChatAt(baseURL, wsId, id, seededIso(offsetMinutes), promptPreview);
}

/**
 * Seed a plain completed chat at an explicit ISO timestamp (e.g. relative to
 * wall-clock now via `nowRelativeIso`). Returns the chat id.
 */
export async function seedPlainChatAt(
    baseURL: string,
    wsId: string,
    id: string,
    iso: string,
    promptPreview?: string,
): Promise<string> {
    await seedProcess(baseURL, id, {
        type: 'chat',
        status: 'completed',
        workspaceId: wsId,
        promptPreview: promptPreview ?? `Plain chat ${id}`,
        startTime: iso,
        endTime: iso,
        metadata: { type: 'chat', workspaceId: wsId, mode: 'ask' },
    });
    return id;
}

/** ISO timestamp `offsetMinutes` from real wall-clock now (for bracketing run-backed groups). */
export function nowRelativeIso(offsetMinutes: number): string {
    return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
}

/**
 * Seed a Ralph session: one grilling process + `iterations` executing
 * iterations, all sharing `sessionId`. Returns the ordered process ids
 * (grill first, then iterations) — this is the range-selection unit.
 */
export async function seedRalphSession(
    baseURL: string,
    wsId: string,
    sessionId: string,
    opts: { iterations?: number; goal?: string; baseOffsetMinutes?: number } = {},
): Promise<{ sessionId: string; grillId: string; iterationIds: string[]; allIds: string[] }> {
    const iterations = opts.iterations ?? 2;
    const goal = opts.goal ?? `Ralph goal for ${sessionId}`;
    const base = opts.baseOffsetMinutes ?? 0;

    const grillId = `${sessionId}-grill`;
    const grillTs = seededIso(base);
    await seedProcess(baseURL, grillId, {
        type: 'chat',
        status: 'completed',
        workspaceId: wsId,
        promptPreview: `Grill: ${goal}`,
        startTime: grillTs,
        endTime: grillTs,
        metadata: {
            type: 'chat',
            workspaceId: wsId,
            mode: 'ask',
            ralph: { sessionId, phase: 'grilling', currentIteration: 0, originalGoal: goal },
        },
    });

    const iterationIds: string[] = [];
    for (let i = 1; i <= iterations; i++) {
        const iterId = `${sessionId}-iter-${i}`;
        const iterTs = seededIso(base + i);
        await seedProcess(baseURL, iterId, {
            type: 'chat',
            status: 'completed',
            workspaceId: wsId,
            promptPreview: `Iteration ${i}`,
            startTime: iterTs,
            endTime: iterTs,
            metadata: {
                type: 'chat',
                workspaceId: wsId,
                mode: 'autopilot',
                ralph: { sessionId, phase: 'executing', currentIteration: i, originalGoal: goal },
            },
        });
        iterationIds.push(iterId);
    }

    return { sessionId, grillId, iterationIds, allIds: [grillId, ...iterationIds] };
}

/**
 * Seed a spawned sub-conversation tree: a root chat plus descendants linked via
 * `parentProcessId` (same path a real `send_to_conversation` create takes). The
 * default shape is root → [child-1 → grandchild, child-2]. Returns the ids in
 * pre-order (root, child-1, grandchild, child-2).
 */
export async function seedSpawnedTree(
    baseURL: string,
    wsId: string,
    rootId: string,
    opts: { baseOffsetMinutes?: number } = {},
): Promise<{ rootId: string; child1Id: string; grandchildId: string; child2Id: string; allIds: string[] }> {
    const base = opts.baseOffsetMinutes ?? 0;
    const child1Id = `${rootId}-child-1`;
    const grandchildId = `${rootId}-gc-1`;
    const child2Id = `${rootId}-child-2`;

    const seedNode = async (id: string, offset: number, parentProcessId?: string) => {
        const ts = seededIso(base + offset);
        await seedProcess(baseURL, id, {
            type: 'chat',
            status: 'completed',
            workspaceId: wsId,
            promptPreview: `Spawned ${id}`,
            startTime: ts,
            endTime: ts,
            metadata: { type: 'chat', workspaceId: wsId, mode: 'ask' },
            ...(parentProcessId ? { parentProcessId } : {}),
        });
    };

    await seedNode(rootId, 0);
    await seedNode(child1Id, 1, rootId);
    await seedNode(grandchildId, 2, child1Id);
    await seedNode(child2Id, 3, rootId);

    return { rootId, child1Id, grandchildId, child2Id, allIds: [rootId, child1Id, grandchildId, child2Id] };
}
