import { describe, it, expect } from 'vitest';
import { createListRemoteServersTool } from '../../src/server/llm-tools/list-remote-servers-tool';

describe('list_remote_servers chat tool', () => {
    it('returns the server rows', async () => {
        const rows = [{ id: 'local', name: 'laptop', kind: 'local' as const, connection: 'online' as const }];
        const { tool } = createListRemoteServersTool(async () => rows);
        expect(tool.name).toBe('list_remote_servers');
        expect(await (tool.handler as any)({}, {})).toEqual({ servers: rows });
    });

    it('marks the calling project\'s default server', async () => {
        const rows = [
            { id: 'local', name: 'laptop', kind: 'local' as const, connection: 'online' as const },
            { id: 'devbox', name: 'Devbox', kind: 'url' as const, connection: 'online' as const },
        ];
        const { tool } = createListRemoteServersTool(async () => rows, () => 'devbox');
        const { servers } = await (tool.handler as any)({}, {});
        expect(servers.map((row: { projectDefault?: true }) => row.projectDefault)).toEqual([undefined, true]);
        const plain = createListRemoteServersTool(async () => rows, () => undefined).tool;
        expect(await (plain.handler as any)({}, {})).toEqual({ servers: rows });
    });

    it('returns an error instead of throwing', async () => {
        const { tool } = createListRemoteServersTool(async () => { throw new Error('registry unavailable'); });
        expect(await (tool.handler as any)({}, {})).toEqual({ error: 'registry unavailable' });
    });
});
