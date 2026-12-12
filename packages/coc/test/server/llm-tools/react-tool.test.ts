import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createReactTool } from '../../../src/server/llm-tools/react-tool';
import { isLlmToolApprovalGateable, isScriptableLlmTool, LLM_TOOL_REGISTRY } from '../../../src/server/llm-tools/llm-tool-registry';
import { buildChatToolBundle, type ChatToolBundleOptions } from '../../../src/server/executors/chat-tool-builder';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';

const invocation = { sessionId: 's', toolCallId: 'c', toolName: 'react', arguments: {} };

describe('createReactTool', () => {
    const tool = createReactTool();

    it('takes a single required emoji', () => {
        expect(tool.name).toBe('react');
        expect(tool.parameters).toMatchObject({ required: ['emoji'], properties: { emoji: { type: 'string' } } });
        expect(tool.description).toMatch(/never replaces your reply/);
    });

    it.each(['🎉', ' 👍 ', '👍🏽', '❤️', '👨‍👩‍👧'])('accepts %j', async emoji => {
        await expect(tool.handler!({ emoji }, invocation)).resolves.toEqual({ reacted: emoji.trim() });
    });

    it.each(['', '  ', 'yay', 'great 🎉', '🎉🎉🎉🎉🎉🎉🎉🎉🎉'])('rejects %j', async emoji => {
        await expect(tool.handler!({ emoji }, invocation)).rejects.toThrow('Expected a single emoji');
    });

    it('is registered on by default, not scriptable, never approval-gated', () => {
        expect(LLM_TOOL_REGISTRY.find(t => t.name === 'react')?.enabledByDefault).toBe(true);
        expect(isScriptableLlmTool('react')).toBe(false);
        expect(isLlmToolApprovalGateable('react')).toBe(false);
    });
});

describe('react in buildChatToolBundle', () => {
    const WS = 'ws-react';
    let tmpDir: string;
    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'react-tool-bundle-'));
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [] });
    });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const names = (overrides: Partial<ChatToolBundleOptions> = {}) => buildChatToolBundle({
        dataDir: tmpDir, store: {} as any, workspaceId: WS, processId: 'p',
        askUser: { enabled: true, deps: { emitQuestions: vi.fn(async () => {}), computeTurnIndex: () => 1 } },
        toolScriptingEnabled: false, canvasToolsEnabled: false, kustoToolsEnabled: false, systemOneToolEnabled: false,
        ...overrides,
    }).tools.map(t => t.name);

    it('is offered in chats a person reads', () => {
        expect(names()).toContain('react');
    });

    it('is left out without a person, in PR outcome reviews, or when disabled', () => {
        expect(names({ askUser: undefined })).not.toContain('react');
        expect(names({ unattendedScript: true })).not.toContain('react');
        expect(names({ sentinelPrOutcomeReview: true })).not.toContain('react');
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: ['react'] });
        expect(names()).not.toContain('react');
    });
});
