/**
 * Regression: a chat's pad is removed together with the chat (AC-04), while
 * updates such as archiving keep it. Uses the real server wiring
 * (createExecutionServer → onProcessRemoved → ChatPadStore.deletePad).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../../src/server/index';
import { ChatPadStore } from '../../../src/server/pad/pad-store';
import type { ExecutionServer } from '../../../src/server/types';
import { repoChatListRequest } from '../../helpers/repo-chat-list-rpc-request';

describe('Chat Pad chat lifecycle', () => {
    let server: ExecutionServer;
    let tmpDir: string;
    let store: SqliteProcessStore;
    const wsId = 'ws-pad-life';

    const addChat = (id: string) => store.addProcess({
        id, type: 'chat', status: 'completed', promptPreview: id,
        startTime: new Date('2026-01-01T00:00:00Z'),
        metadata: { type: 'chat', workspaceId: wsId, mode: 'ask' },
    } as any);
    const waitFor = async (check: () => boolean) => {
        for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 20));
        return check();
    };

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pad-life-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
        await store.registerWorkspace({ id: wsId, name: 'Pad', rootPath: path.join(tmpDir, 'repo') });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: tmpDir, store });
    });

    afterEach(async () => {
        await server.close();
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('deletes the pad when its chat is deleted and keeps other pads', async () => {
        await addChat('chat-gone');
        await addChat('chat-kept');
        const pads = new ChatPadStore(store.getDatabase(), tmpDir);
        pads.setValue(wsId, 'chat-gone', 'Request ID', 'req-1', 'ai');
        pads.setValue(wsId, 'chat-kept', 'Region', 'westus', 'ai');

        const res = await repoChatListRequest(
            `http://${server.host}:${server.port}/api/workspaces/${wsId}/history/chat-gone`,
            { method: 'DELETE' },
        );
        expect(res.status).toBe(204);

        expect(await waitFor(() => pads.getPad(wsId, 'chat-gone').revision === 0)).toBe(true);
        expect(pads.getPad(wsId, 'chat-gone')).toEqual({ rows: [], note: '', revision: 0 });
        expect(pads.getPad(wsId, 'chat-kept').rows).toEqual([
            expect.objectContaining({ key: 'Region', value: 'westus' }),
        ]);
    });

    it('keeps the pad when the chat is archived (updated)', async () => {
        await addChat('chat-archived');
        const pads = new ChatPadStore(store.getDatabase(), tmpDir);
        pads.setValue(wsId, 'chat-archived', 'Incident', 'INC-9', 'ai');

        await store.updateProcess('chat-archived', { metadata: { type: 'chat', workspaceId: wsId, mode: 'ask', archived: true } } as any);

        expect(pads.getPad(wsId, 'chat-archived').rows).toEqual([
            expect.objectContaining({ key: 'Incident', value: 'INC-9' }),
        ]);
    });
});
