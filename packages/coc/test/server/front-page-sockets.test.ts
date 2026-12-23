/** The page sockets that coc-server owns, seen from this server; the whole path runs in rust-front-page-sockets.conformance.test.ts. */
import { describe, expect, it, vi } from 'vitest';
import { FrontPageSockets, pageSocketsFrontRegistration } from '../../src/server/streaming/front-page-sockets';
import { ProcessWebSocketServer } from '../../src/server/streaming/websocket';

function pages(answer: object = {}) {
    const channel = {
        call: vi.fn(async () => 3), upgrade: vi.fn(),
        stream: vi.fn(async (_store: string, _op: string, _body: unknown, onLine: (line: unknown) => void) => { onLine(answer); }),
    };
    const front = new FrontPageSockets('data', channel as never);
    return { channel, front, server: new ProcessWebSocketServer(front) };
}
const request = (channel: ReturnType<typeof pages>['channel']) => JSON.parse((channel.stream.mock.calls.at(-1)![2] as { request: string }).request);

describe('front page sockets', () => {
    it('streams the settings, then what happens, in order', () => {
        const { server } = pages();
        const open = pageSocketsFrontRegistration({ getWsServer: () => server }).streams!['page-updates'];
        server.browserControl.setEnabledGetter(() => true);
        const lines: Record<string, unknown>[] = [];
        const stop = open({}, line => lines.push(line as Record<string, unknown>))!;
        server.broadcastProcessEvent({ type: 'process-updated', process: { id: 'p', workspaceId: 'w', status: 'completed', promptPreview: '', startTime: '' } });
        server.broadcastProcessEvent({ type: 'process-removed', processId: 'p' });
        server.browserControl.forgetConversation('w', 'p');
        stop();
        server.browserControl.syncPolicies();
        const chat = { workspaceId: 'w', processId: 'p' };
        expect(lines).toEqual([
            { policy: { enabled: true, takeover: false, cursor: true, approval: true }, dataDir: expect.stringMatching(/data$/) },
            { finish: chat }, { all: expect.stringContaining('"process-updated"') }, { forget: chat },
        ]);
    });

    it('has no stream for a server that owns its sockets', () => {
        const open = pageSocketsFrontRegistration({ getWsServer: () => new ProcessWebSocketServer() }).streams!['page-updates'];
        expect(open({}, () => {})).toBeUndefined();
    });

    it('answers with what the window said, or why not', async () => {
        const good = pages({ answer: '{"text":"hi"}' });
        await expect(good.server.browserControl.execute('w', 'p', { action: 'snapshot' }, undefined, undefined, 't')).resolves.toEqual({ text: 'hi' });
        expect(request(good.channel)).toMatchObject({ workspaceId: 'w', processId: 'p', turnId: 't', inputAllowed: true });
        await expect(good.server.browserControl.getHumanTakeoverRevision('w', 'p')).resolves.toBe(3);
        const bad = pages({ error: 'No dashboard is available for this workspace' });
        await expect(bad.server.dashboardDiscovery.listWorkspaces('w')).rejects.toThrow('No dashboard is available for this workspace');
    });

    it('rejects a stopped call with its reason, and keeps one turn per signal', async () => {
        const { channel, server } = pages();
        const stop = new AbortController();
        const turns = new Set<string>();
        channel.stream.mockImplementation(async () => { turns.add(request(channel).newTurnId); throw new Error('the call was cancelled'); });
        const execute = () => server.browserControl.execute('w', 'p', { action: 'snapshot' }, undefined, stop.signal);
        await expect(execute()).rejects.toThrow('the call was cancelled');
        const second = execute();
        stop.abort(new Error('stopped by the user'));
        await expect(second).rejects.toThrow('stopped by the user');
        expect(turns.size).toBe(1);
        await expect(execute()).rejects.toThrow('stopped by the user');
        expect(channel.stream).toHaveBeenCalledTimes(2);
    });

    it('hands the sockets on once this server let them in', () => {
        const { channel, server } = pages();
        const socket = { on: vi.fn(), destroy: vi.fn() };
        server.handleUpgrade({} as never, socket as never, Buffer.alloc(0));
        expect(channel.upgrade).toHaveBeenCalledWith('page', {}, socket, Buffer.alloc(0));
        server.closeAll();
        expect(socket.destroy).toHaveBeenCalled();
    });
});
