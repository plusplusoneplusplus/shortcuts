/** The `codex.baseUrl` setting: how Codex starts, and the check before each request. */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setCodexBaseUrl } from '../../../src/agents/codex-base-url';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';

const UNUSED = 'http://127.0.0.1:9';

function thread() {
    return {
        id: 't1',
        runStreamed: vi.fn(async () => ({
            events: (async function* () {
                yield { type: 'thread.started' as const, thread_id: 't1' };
                yield { type: 'item.completed' as const, item: { id: 'i1', type: 'agent_message', text: 'ok' } };
            })(),
        })),
    };
}

describe('codex.baseUrl', () => {
    let service: CodexSDKService;
    let started: number;
    let proxies: http.Server[];
    let paths: string[];
    /** The internals these tests set or read. */
    let internals: {
        availabilityCache: unknown; codexCtor: unknown; sdk: unknown; appServerClientFactory: unknown;
        resolveCodexSpawn(): { prefixArgs: string[] };
        compactOnAppServer: unknown;
    };

    async function proxy(status = 200): Promise<string> {
        const server = http.createServer((request, response) => { paths.push(request.url!); response.writeHead(status).end(); });
        proxies.push(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    beforeEach(() => {
        [started, proxies, paths] = [0, [], []];
        service = new CodexSDKService();
        internals = service as unknown as typeof internals;
        const client = () => { started++; return { startThread: thread, resumeThread: thread }; };
        internals.availabilityCache = { available: true };
        internals.codexCtor = class {};
        internals.appServerClientFactory = client;
        internals.sdk = { startThread: thread, resumeThread: thread };
    });
    afterEach(() => {
        setCodexBaseUrl('');
        service.dispose();
        for (const server of proxies) server.close();
    });

    it('goes before the arguments of everything Codex is started for, and is absent by default', async () => {
        const plain = internals.resolveCodexSpawn().prefixArgs;
        expect(plain.join(' ')).not.toContain('openai_base_url');
        expect(await service.catalogLaunch()).not.toHaveProperty('proxy');
        setCodexBaseUrl('http://127.0.0.1:8080/');
        const args = [...plain, '-c', 'openai_base_url="http://127.0.0.1:8080/codex"'];
        expect(internals.resolveCodexSpawn().prefixArgs).toEqual(args);
        expect(await service.catalogLaunch()).toMatchObject({ args, proxy: 'http://127.0.0.1:8080/' });
    });

    it('fails a request at once when nothing answers, without starting Codex', async () => {
        setCodexBaseUrl(UNUSED);
        const error = `Nothing answered at ${UNUSED}. Check that the proxy is running.`;
        expect(await service.sendMessage({ prompt: 'hi', keepWarm: true, warmKey: 'c', sessionId: 't1' })).toEqual({ success: false, error, sessionId: 't1' });
        internals.compactOnAppServer = vi.fn();
        await expect(service.compactSession('t1')).rejects.toThrow(error);
        expect(internals.compactOnAppServer).not.toHaveBeenCalled();
        expect(started).toBe(0);
    });

    it('fails a request when something else answers, and runs it once the proxy does', async () => {
        setCodexBaseUrl(await proxy(404));
        expect((await service.sendMessage({ prompt: 'hi' })).error).toContain('HTTP 404');
        setCodexBaseUrl(await proxy());
        expect(await service.sendMessage({ prompt: 'hi' })).toMatchObject({ success: true, response: 'ok' });
        expect(paths).toEqual(['/health', '/health']);
    });

    it('restarts a warm Codex when the address changed, and only then', async () => {
        const send = async () => expect(await service.sendMessage({ prompt: 'hi', keepWarm: true, warmKey: 'c' })).toMatchObject({ success: true });
        await send();
        await send();
        expect(started).toBe(1);
        setCodexBaseUrl(await proxy());
        await send();
        await send();
        expect(started).toBe(2);
        setCodexBaseUrl('');
        await send();
        expect(started).toBe(3);
    });
});
