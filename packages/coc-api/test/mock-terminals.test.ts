import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('mock terminals on ServerService', () => {
    let server: MockCocServer;
    let client: ReturnType<typeof createCocClient<typeof ServerService>>;
    beforeAll(async () => {
        server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        client = createCocClient(ServerService, createCocTransport({ baseUrl: server.url }));
    });
    afterAll(async () => { await server.close(); });

    const codeOf = (work: Promise<unknown>) => work.then(() => undefined, (err: unknown) => ConnectError.from(err).code);

    it('lists no sessions and answers NOT_FOUND for delete and restart', async () => {
        expect((await client.listTerminals({ repoId: 'repo-1' })).terminals).toEqual([]);
        expect(await codeOf(client.deleteTerminal({ repoId: 'repo-1', id: 's1' }))).toBe(Code.NotFound);
        expect(await codeOf(client.restartTerminal({ repoId: 'repo-1', id: 's1' }))).toBe(Code.NotFound);
    });
});
