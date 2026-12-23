/**
 * A wrong remote server id is reported as unknown (with the likely intended
 * server), never as a server being offline.
 */

import { describe, expect, it, vi } from 'vitest';
import { RemoteChatAdmissionError, unknownRemoteServerMessage } from '../../../src/server/servers/workspace-directory';
import { createWorkspaceDirectory } from '../../helpers/fetch-directory';

const SERVER_ID = '57daa059-b035-4ac4-aa4a-f55063905b8a';
const TYPO_ID = '57daa059-b035-4ac4-aa4a-f55063905b8';

function directory(servers: Array<{ id: string; label?: string; effectiveUrl?: string }>) {
    const fetchImpl = vi.fn(async () => { throw new Error('no network in this test'); }) as unknown as typeof fetch;
    return {
        fetchImpl,
        directory: createWorkspaceDirectory({
            store: {} as never,
            remoteServers: { list: () => servers.map(s => ({ kind: 'url', ...s }) as never) },
            fetchImpl,
        }),
    };
}

describe('unknownRemoteServerMessage', () => {
    it('suggests the registered id one character away and lists the valid ones', () => {
        const message = unknownRemoteServerMessage([
            { id: SERVER_ID, label: 'ubuntu-arm' } as never,
            { id: 'other-server' } as never,
        ], TYPO_ID);
        expect(message).toBe(`No registered remote server has id '${TYPO_ID}'. Did you mean '${SERVER_ID}' (ubuntu-arm)? `
            + `Registered servers: '${SERVER_ID}' (ubuntu-arm), 'other-server'.`);
    });
});

describe('postRemoteChat with a server id that is wrong or offline', () => {
    const request = { serverId: TYPO_ID, workspaceId: 'sandbox-1', processId: 'queue_target', content: 'Next' };

    it('names an unknown id as unknown, with the closest registered server, and contacts nothing', async () => {
        const { directory: dir, fetchImpl } = directory([{ id: SERVER_ID, label: 'ubuntu-arm', effectiveUrl: 'http://127.0.0.1:1' }]);
        const error = await dir.postRemoteChat!(request).catch(e => e);
        expect(error).toBeInstanceOf(RemoteChatAdmissionError);
        expect(error.dispatchState).toBe('not-started');
        expect(error.message).toContain(`No registered remote server has id '${TYPO_ID}'. Did you mean '${SERVER_ID}' (ubuntu-arm)?`);
        expect(error.message).toContain('No follow-up was sent.');
        expect(error.message).not.toMatch(/offline/);
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('names a registered server without an endpoint as offline', async () => {
        const { directory: dir } = directory([{ id: SERVER_ID, label: 'ubuntu-arm' }]);
        const error = await dir.postRemoteChat!({ ...request, serverId: SERVER_ID }).catch(e => e);
        expect(error).toBeInstanceOf(RemoteChatAdmissionError);
        expect(error.message).toBe('Remote server "ubuntu-arm" is registered but offline (no reachable endpoint). No follow-up was sent.');
    });
});

describe('startRemoteChat with an unknown server id', () => {
    it('suggests the closest registered server', async () => {
        const { directory: dir } = directory([{ id: SERVER_ID, label: 'ubuntu-arm', effectiveUrl: 'http://127.0.0.1:1' }]);
        const error = await dir.startRemoteChat({ serverId: TYPO_ID, workspaceId: 'ws', content: 'Go' } as never).catch(e => e);
        expect(error).toBeInstanceOf(RemoteChatAdmissionError);
        expect(error.message).toContain(`Did you mean '${SERVER_ID}' (ubuntu-arm)?`);
        expect(error.message).toContain('The chat was not started.');
    });
});
