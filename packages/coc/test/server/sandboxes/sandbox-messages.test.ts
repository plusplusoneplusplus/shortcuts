import { describe, expect, it } from 'vitest';
import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { SandboxSchema } from '@plusplusoneplusplus/coc-api';
import type { SandboxChat, SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { sandboxJson } from '../../../src/server/sandboxes/sandbox-messages';
import { sandboxMessage } from '../../helpers/sandbox-host-rpc';

const sandbox: SandboxInfo = {
    id: 'sb1', title: 'Fix it', status: 'ready', workspaceId: 'sandbox-sb1', rootPath: '/sb/sb1', branch: 'coc/fix',
    repos: [], createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:05.000Z', chats: [],
};

/** The record as read from another server's answer. */
const received = (extra: Partial<SandboxInfo> = {}) =>
    sandboxJson(fromBinary(SandboxSchema, toBinary(SandboxSchema, sandboxMessage({ ...sandbox, ...extra }))));
const receivedChat = (chat: SandboxChat) => received({ chats: [chat] }).chats![0];

describe('a sandbox of another server', () => {
    it('is read back as its record', () => {
        const full: Partial<SandboxInfo> = {
            repos: [{
                url: 'https://example.test/acme/app.git', name: 'app', path: '/sb/sb1/app', readOnly: false, baseSha: 'deadbeef',
                setup: { command: 'npm ci', ok: false, output: 'boom' },
                pullRequest: { url: 'https://example.test/acme/app/pull/7', id: 7, state: 'merged', stateAt: '2026-12-13T06:00:00.000Z' },
            }],
            available: [{ url: 'https://example.test/acme/docs.git', name: 'docs', readOnly: true }],
            origin: { server: 'mac-id', project: 'p1', instructions: 'be brief' }, requestId: 'r1', sizeBytes: 1234,
            firstChat: { state: 'started', processId: 'c1' },
        };
        expect(received(full)).toEqual({ ...sandbox, ...full });
        expect(received({ status: 'parked', parkedAt: sandbox.updatedAt })).toMatchObject({ status: 'parked', parkedAt: sandbox.updatedAt });
        expect(received({ status: 'removed' }).status).toBe('removed');
    });

    it('has the chats with their limits, questions, artifacts and start', () => {
        for (const chat of [
            { processId: 'p', status: 'failed', usageLimitRetryAt: '2026-12-21T09:07:00.000Z', usageLimitProvider: 'claude' },
            { processId: 'p', status: 'completed', pendingAskUserCount: 1, pendingAskUserBatchId: 'b1' },
            { processId: 'p', status: 'running', startedAt: '2026-12-13T10:00:07.000Z' },
            { processId: 'p', status: 'completed', artifacts: [{ id: 'a1', title: 'Findings', kind: 'markdown', updatedAt: '2026-01-02T03:04:05.000Z' }, { id: 'a2', title: 'Mock', kind: 'html' }] },
        ]) {expect(receivedChat(chat)).toEqual(chat);}
        expect(receivedChat({ processId: 'p', status: 'failed' }).usageLimitProvider).toBeUndefined();
    });

    it('carries the commits not pushed, and leaves the field out when there are none or the server is older', () => {
        expect(received({ unpushedCommits: 2 }).unpushedCommits).toBe(2);
        expect(received()).not.toHaveProperty('unpushedCommits');
    });

    it('carries startup timings: its steps and its first chat\'s queue time', () => {
        const startup: SandboxInfo['startup'] = { steps: [{ step: 'clone', repo: 'app', ms: 4200 }, { step: 'setup', repo: 'app', ms: 900, failed: true }], totalMs: 5300 };
        expect(received({ startup, firstChat: { state: 'started', processId: 'p1', queuedAt: '2026-12-13T10:00:06.000Z' } }))
            .toMatchObject({ startup, firstChat: { queuedAt: '2026-12-13T10:00:06.000Z' } });
        expect(received()).not.toHaveProperty('startup');
    });
});
