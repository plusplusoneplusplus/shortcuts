import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createChecklistTool } from '../../../src/server/llm-tools/checklist-tool';
import { isLlmToolApprovalGateable, isScriptableLlmTool, LLM_TOOL_REGISTRY } from '../../../src/server/llm-tools/llm-tool-registry';
import { buildChatToolBundle, type ChatToolBundleOptions } from '../../../src/server/executors/chat-tool-builder';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'update_checklist', arguments: {} };

describe('createChecklistTool', () => {
    const tool = createChecklistTool();

    it('takes ordered steps with a status each', () => {
        expect(tool.name).toBe('update_checklist');
        expect(tool.parameters).toMatchObject({ required: ['steps'], properties: { steps: { type: 'array' }, title: { type: 'string' } } });
    });

    it('accepts a list and reports progress', async () => {
        const steps = [
            { text: 'Reproduce', status: 'done' as const },
            { text: 'Fix', status: 'in_progress' as const },
            { text: 'Test', status: 'pending' as const },
        ];
        await expect(tool.handler!({ title: 'Fix export', steps }, invocation)).resolves.toEqual({ updated: true, done: 1, total: 3 });
    });

    it.each([
        [[], 'at least one step'],
        [[{ text: '  ', status: 'done' }], 'needs text'],
        [[{ text: 'x'.repeat(201), status: 'done' }], 'needs text'],
        [[{ text: 'Fix', status: 'started' }], 'status is done'],
        [Array.from({ length: 31 }, () => ({ text: 'a', status: 'pending' })), 'at most 30'],
    ])('rejects bad steps %#', async (steps, message) => {
        await expect(tool.handler!({ steps: steps as any }, invocation)).rejects.toThrow(message);
    });

    it('is registered on by default, not scriptable, never approval-gated', () => {
        expect(LLM_TOOL_REGISTRY.find(t => t.name === 'update_checklist')?.enabledByDefault).toBe(true);
        expect(isScriptableLlmTool('update_checklist')).toBe(false);
        expect(isLlmToolApprovalGateable('update_checklist')).toBe(false);
    });
});

describe('update_checklist in buildChatToolBundle', () => {
    const WS = 'ws-checklist';
    let tmpDir: string;
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checklist-tool-bundle-'));
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [] });
    });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const names = (overrides: Partial<ChatToolBundleOptions> = {}) => buildChatToolBundle({
        dataDir: tmpDir, store: {} as any, workspaceId: WS, processId: 'p',
        askUser: { enabled: true, deps: { emitQuestions: vi.fn(async () => {}), computeTurnIndex: () => 1 } },
        toolScriptingEnabled: false, canvasToolsEnabled: false, kustoToolsEnabled: false, systemOneToolEnabled: false,
        ...overrides,
    }).tools.map(t => t.name);

    it('is offered in chats a person reads, and left out otherwise or when disabled', () => {
        expect(names()).toContain('update_checklist');
        expect(names({ askUser: undefined })).not.toContain('update_checklist');
        expect(names({ sentinelPrOutcomeReview: true })).not.toContain('update_checklist');
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: ['update_checklist'] });
        expect(names()).not.toContain('update_checklist');
    });
});
