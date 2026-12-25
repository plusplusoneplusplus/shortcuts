import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { API_VERSION, ServerService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { itUnlessGap } from './helpers';

describe.each(conformanceTargets())('ServerService ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    itUnlessGap(factory, 'serverIdentity')('describes the server', async () => {
        const { server } = await t.client(ServerService).getServer({});
        expect(server).toBeDefined();
        expect(server!.name).not.toBe('');
        // Source-only fixtures identify as dev without generated release metadata.
        expect(server!.version).toMatch(/^(?:dev$|\d+\.\d+\.\d+)/);
        expect(server!.identity).toMatch(/^[0-9a-f-]{36}$/);
        expect(server!.apiVersion).toBe(API_VERSION);
        const startedAt = timestampDate(server!.startedAt!);
        expect(startedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('keeps the same identity and start time across calls', async () => {
        const client = t.client(ServerService);
        const a = (await client.getServer({})).server!;
        const b = (await client.getServer({})).server!;
        expect(b.identity).toBe(a.identity);
        expect(timestampDate(b.startedAt!).getTime()).toBe(timestampDate(a.startedAt!).getTime());
    });

    const codeOf = (work: Promise<unknown>) => work.then(() => undefined, (err: unknown) => ConnectError.from(err).code);

    // Only coc-server has these; the refusals of a Node server without it are in voice-rpc.test.ts and terminal-rpc.test.ts.
    const inCocServer = it.skipIf(factory.name === 'node server');

    inCocServer('describes voice dictation and rejects unknown models', async () => {
        const client = t.client(ServerService);
        const voice = (await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice;
        expect(['whisper-cpp', 'foundry-local']).toContain(voice!.engine);
        expect(voice!.models.length).toBeGreaterThan(0);
        expect(await codeOf(client.installVoice({ model: 'no-such-model' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(client.deleteVoiceModel({ model: 'no-such-model' }))).toBe(Code.InvalidArgument);
    });

    inCocServer('answers NOT_FOUND for a terminal session that does not exist', async () => {
        const client = t.client(ServerService);
        expect(await codeOf(client.deleteTerminal({ repoId: 'no-such-repo', id: 'no-such-session' }))).toBe(Code.NotFound);
        expect(await codeOf(client.restartTerminal({ repoId: 'no-such-repo', id: 'no-such-session' }))).toBe(Code.NotFound);
    });
});
