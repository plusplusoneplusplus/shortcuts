import { afterEach, expect, it } from 'vitest';
import { API_VERSION } from '@plusplusoneplusplus/coc-api';
import { serverInfoFrontRegistration } from '../../src/server/rpc/server-info-front';
import { backgroundCommandsTracker } from '../../src/server/streaming/background-tasks-registry';

afterEach(() => { backgroundCommandsTracker.dispose(); });

it('says what only this process knows, with the commands chats left running after their turns', async () => {
    const ask = serverInfoFrontRegistration({
        version: '9.9.9', identity: 'id-123', startedAt: new Date('2026-12-12T20:00:00Z'), dataDir: '/data',
        dashboardBuild: () => 'build-1', bindAddress: '0.0.0.0', methods: () => ['coc.v1.ServerService/GetServer'],
    }).queries!['server-info'];
    const facts = {
        version: '9.9.9', identity: 'id-123', startedAt: '2026-12-12T20:00:00Z', apiVersion: API_VERSION, dataDir: '/data',
        dashboardBuild: 'build-1', bindAddress: '0.0.0.0', methods: ['coc.v1.ServerService/GetServer'],
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    expect(await ask({})).toMatchObject(facts);
    expect(await ask({})).not.toHaveProperty('runningBackgroundCommands');
    backgroundCommandsTracker.show('chat-a', [{ id: 'sh1', pid: process.pid }, { id: 'sh2', pid: process.pid }]);
    expect(await ask({})).toMatchObject({ ...facts, runningBackgroundCommands: 2 });
});
