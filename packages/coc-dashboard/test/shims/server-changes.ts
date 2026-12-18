import { vi } from 'vitest';

// Server change signals ride an EventService.Watch stream. Component tests
// have no server: the shim never connects, reports the stream as not live (so
// lists keep their plain polling), and lets a test fire a topic with
// `emitServerChange` (or a reconnect with `emitServerConnected`) from
// test/helpers/server-changes.ts. Tests of the module
// itself call `vi.unmock` on it.
vi.mock('../../src/react/api/serverChanges', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/serverChanges')>();
    const { serverChangesFake, serverKeyOf } = await import('../helpers/server-changes');
    return {
        ...actual,
        subscribeServerChanges: (client: unknown, topic: string, listener: (workspaceIds: string[], ids: string[]) => void) => serverChangesFake.subscribe(topic, listener, serverKeyOf(client)),
        subscribeServerConnected: (client: unknown, listener: (reconnect: boolean) => void) => serverChangesFake.subscribeConnected(listener, serverKeyOf(client)),
        serverChangesLive: () => serverChangesFake.live,
        resetServerChanges: () => serverChangesFake.reset(),
    };
});
