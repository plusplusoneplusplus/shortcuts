import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProcessOutputEvent, ProcessStore } from '@plusplusoneplusplus/forge';
import { createPadSetTool } from '../../../src/server/llm-tools/pad-tools';
import { ChatPadStore, MAX_PAD_KEY_LENGTH, MAX_PAD_VALUE_LENGTH } from '../../../src/server/pad/pad-store';
import { getEffectiveLlmToolRegistry, isScriptableLlmTool, LLM_TOOL_REGISTRY } from '../../../src/server/llm-tools/llm-tool-registry';
import { buildChatToolBundle } from '../../../src/server/executors/chat-tool-builder';
import { CONFIG_FILE_NAME } from '../../../src/config';
import { handleProcessStream } from '../../../src/server/streaming/sse-handler';
import { parseSSEFrames } from '../../helpers/sse-test-utils';
import { createTestDatabase } from '../../helpers/test-database';
import { createMockProcessStore, createProcessFixture } from '../helpers/mock-process-store';

const WS = 'ws-pad';
const PID = 'proc-pad';

describe('pad_set tool', () => {
    let dataDir: string;
    let padStore: ChatPadStore;
    let emitProcessEvent: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pad-tools-'));
        padStore = new ChatPadStore(createTestDatabase(), dataDir);
        emitProcessEvent = vi.fn();
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const call = (key: string, value: string) => createPadSetTool({
        workspaceId: WS, processId: PID, padStore,
        processStore: { emitProcessEvent } as unknown as ProcessStore,
    }).tool.handler!({ key, value }, {} as never) as Promise<any>;
    const lastEvent = () => emitProcessEvent.mock.calls.at(-1)!;

    it('adds a row at the end and emits pad-updated with the full pad', async () => {
        await call('Account', 'contoso');
        const result = await call('Request ID', 'req-1');
        expect(result).toEqual({ success: true, action: 'added', message: 'Saved to pad: Request ID' });
        const pad = padStore.getPad(WS, PID);
        expect(pad.rows.map(r => [r.key, r.value, r.updatedBy])).toEqual([['Account', 'contoso', 'ai'], ['Request ID', 'req-1', 'ai']]);
        expect(lastEvent()).toEqual([PID, { type: 'pad-updated', padUpdate: { ...pad, editor: 'ai', changedRowIds: [pad.rows[1].id] } }]);
    });

    it('overwrites a row the user edited, matching keys loosely and keeping the first label', async () => {
        await call('Request ID', 'req-1');
        const pad = padStore.getPad(WS, PID);
        padStore.replacePad(WS, PID, { rows: [{ id: pad.rows[0].id, key: 'Request ID', value: 'user-edit' }], note: '', expectedRevision: pad.revision });
        const result = await call('request_id', 'req-2');
        expect(result).toMatchObject({ success: true, action: 'updated', message: 'Saved to pad: Request ID' });
        expect(padStore.getPad(WS, PID).rows).toEqual([expect.objectContaining({ id: pad.rows[0].id, key: 'Request ID', value: 'req-2', updatedBy: 'ai' })]);
    });

    it('deletes a row on empty value and emits without changed rows', async () => {
        await call('Region', 'westus');
        const result = await call('region', '');
        expect(result).toMatchObject({ success: true, action: 'deleted', message: 'Removed from pad: Region' });
        expect(padStore.getPad(WS, PID).rows).toEqual([]);
        expect(lastEvent()[1].padUpdate).toMatchObject({ rows: [], revision: 2, editor: 'ai', changedRowIds: [] });
    });

    it('does not emit when deleting a missing key', async () => {
        expect(await call('Nope', '')).toMatchObject({ success: true, action: 'unchanged' });
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });

    it('returns a clear error for over-long input without writing or emitting', async () => {
        const longKey = await call('k'.repeat(MAX_PAD_KEY_LENGTH + 1), 'v');
        const longValue = await call('Key', 'v'.repeat(MAX_PAD_VALUE_LENGTH + 1));
        expect(longKey).toMatchObject({ success: false, error: expect.stringMatching(/64/) });
        expect(longValue).toMatchObject({ success: false, error: expect.stringMatching(/2000|2,000/) });
        expect(padStore.getPad(WS, PID).revision).toBe(0);
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });
});

describe('pad_set registry and gating', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pad-gate-')); });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const build = (overrides: Record<string, unknown> = {}) => buildChatToolBundle({
        dataDir, store: { emitProcessEvent: vi.fn(), getDatabase: createTestDatabase } as never, workspaceId: WS, processId: PID,
        followUpSuggestions: { enabled: false, count: 0 }, ...overrides,
    }).tools.map(t => t.name);

    it('is enabled by default, not scriptable, and advertised only with the flag on', () => {
        expect(LLM_TOOL_REGISTRY.find(t => t.name === 'pad_set')).toMatchObject({ enabledByDefault: true, scriptable: false });
        expect(isScriptableLlmTool('pad_set')).toBe(false);
        expect(getEffectiveLlmToolRegistry().map(t => t.name)).not.toContain('pad_set');
        expect(getEffectiveLlmToolRegistry({ chatPadEnabled: true }).map(t => t.name)).toContain('pad_set');
    });

    it('is offered only while features.chatPad is on, read live from config', () => {
        const configPath = path.join(dataDir, CONFIG_FILE_NAME);
        expect(build()).not.toContain('pad_set');
        fs.writeFileSync(configPath, 'features:\n  chatPad: true\n');
        expect(build()).toContain('pad_set');
        fs.writeFileSync(configPath, 'features:\n  chatPad: false\n');
        expect(build()).not.toContain('pad_set');
        expect(build({ padToolEnabled: true })).toContain('pad_set');
        expect(build({ padToolEnabled: true, includePadTool: false })).not.toContain('pad_set');
        expect(build({ padToolEnabled: true, processId: undefined })).not.toContain('pad_set');
    });
});

describe('pad-updated SSE relay', () => {
    it('relays the payload as a pad-updated frame', async () => {
        const store = createMockProcessStore();
        let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });
        store.processes.set('p-pad', createProcessFixture({ id: 'p-pad', status: 'running' }));
        const chunks: string[] = [];
        const res = { writeHead: vi.fn(), flushHeaders: vi.fn(), write: vi.fn((c: string) => { chunks.push(c); }), end: vi.fn() };
        await handleProcessStream(new PassThrough() as unknown as IncomingMessage, res as unknown as ServerResponse, 'p-pad', store);
        const padUpdate = { rows: [], note: 'n', revision: 3, editor: 'user', changedRowIds: [] };
        outputCallback!({ type: 'pad-updated', padUpdate } as unknown as ProcessOutputEvent);
        const frames = parseSSEFrames(chunks).filter(f => f.event === 'pad-updated');
        expect(frames.map(f => f.data)).toEqual([padUpdate]);
    });
});
