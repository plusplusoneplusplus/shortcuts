import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CocToolRuntime, runToolScript, type Tool } from '../../../src/agents';
import { approvalOf, servedByCocServer, servedToolOf } from '../../../src/agents/types';
import {
    applyLlmToolApprovalGate,
    formatLlmToolApprovalArgs,
    type LlmToolApprovalRecord,
} from '../../../src/server/executors/llm-tool-approval-gate';
import { llmToolApprovalConstants } from '@plusplusoneplusplus/coc-native';

import { createRunToolScriptTool } from '../../../src/server/llm-tools/run-tool-script-tool';
import { DangerousCommandSessionApprovals } from '../../../src/server/executors/dangerous-command-session-approvals';
import { buildChatToolBundle, type ChatToolBundleOptions } from '../../../src/server/executors/chat-tool-builder';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import {
    createAskUserTool,
    type AskUserSSEPayload,
} from '../../../src/server/llm-tools/ask-user-tool';
import { behindCocServer } from '../../helpers/coc-server-channel';

behindCocServer();

const {
    LLM_TOOL_APPROVAL_ARGS_CAP,
    LLM_TOOL_DENIED_MESSAGE,
    LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
    KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
} = llmToolApprovalConstants();

/** Runs one unattended script in the shared engine and returns its JSON result. */
async function runUnattendedScript(options: { code: string; state: unknown; runtime: CocToolRuntime; allowNestedScripts: boolean }): Promise<unknown> {
    const run = await runToolScript({ code: options.code, state: options.state, requireJsonResult: true,
        allowNestedScripts: options.allowNestedScripts, runtime: options.runtime, scriptToolCallId: '', depth: 1 });
    if (!run.ok) throw new Error(run.error?.message ?? 'Script failed');
    return run.result;
}


const invocation = { sessionId: 's', toolCallId: 'call-1', toolName: 'send_message', arguments: {} };

function makeTool(name: string, result: unknown = 'ran'): Tool<any> & { handler: ReturnType<typeof vi.fn> } {
    return { name, description: name, handler: vi.fn(async () => result) } as any;
}

describe('applyLlmToolApprovalGate', () => {
    let approvals: DangerousCommandSessionApprovals;
    let records: LlmToolApprovalRecord[];

    beforeEach(() => {
        approvals = new DangerousCommandSessionApprovals();
        records = [];
    });

    function gate(tools: Tool<any>[], overrides: Partial<Parameters<typeof applyLlmToolApprovalGate>[1]> = {}) {
        return applyLlmToolApprovalGate(tools, {
            processId: 'proc-1',
            approvalRequired: ['send_message'],
            isInteractive: () => true,
            getAskApproval: () => undefined,
            approvals,
            onDecision: r => records.push(r),
            ...overrides,
        });
    }

    it('returns the same tools untouched when the list is empty', () => {
        const tools = [makeTool('send_message')];
        const out = gate(tools, { approvalRequired: [] });
        expect(out).toBe(tools);
        expect(out[0].handler).toBe(tools[0].handler);
    });

    it('never wraps ask_user or suggest_follow_ups, even when listed', () => {
        const tools = [makeTool('ask_user'), makeTool('suggest_follow_ups')];
        const out = gate(tools, { approvalRequired: ['ask_user', 'suggest_follow_ups'] });
        expect(out).toBe(tools);
    });

    it('settles a call that coc-server runs without running it here', async () => {
        const inner = servedByCocServer(makeTool('send_message'), { context: () => ({ processId: 'proc-1' }), host: () => ({}) });
        const askApproval = vi.fn().mockResolvedValueOnce('deny').mockResolvedValueOnce('approve-session');
        const [gated] = gate([inner], { getAskApproval: () => askApproval });
        expect(servedToolOf(gated)!.context()).toEqual({ processId: 'proc-1' });
        const settle = approvalOf(gated)!;
        expect(await settle({ a: 1 }, invocation)).toMatchObject({ resultType: 'denied', textResultForLlm: LLM_TOOL_DENIED_MESSAGE });
        expect(await settle({ a: 1 }, invocation)).toBeUndefined();
        expect(await settle({ a: 1 }, invocation)).toBeUndefined();
        expect(askApproval).toHaveBeenCalledTimes(2);
        expect(records.map(r => r.outcome)).toEqual(['deny', 'approve-session', 'approve-session']);
        expect(inner.handler).not.toHaveBeenCalled();
    });

    it('leaves tools that are not listed alone', () => {
        const other = makeTool('search_conversations');
        const out = gate([other, makeTool('send_message')]);
        expect(out[0]).toBe(other);
        expect(out[1].handler).not.toBe(other.handler);
    });

    it('auto-allows on a non-interactive turn without prompting', async () => {
        const tool = makeTool('send_message');
        const askApproval = vi.fn();
        const [wrapped] = gate([tool], { isInteractive: () => false, getAskApproval: () => askApproval });
        await expect(wrapped.handler!({ a: 1 }, invocation)).resolves.toBe('ran');
        expect(askApproval).not.toHaveBeenCalled();
        expect(tool.handler).toHaveBeenCalledWith({ a: 1 }, invocation);
        expect(records).toEqual([{ toolName: 'send_message', toolCallId: 'call-1', outcome: 'auto-allowed' }]);
    });

    it('auto-allows when no approval channel exists', async () => {
        const tool = makeTool('send_message');
        const [wrapped] = gate([tool]);
        await expect(wrapped.handler!({}, invocation)).resolves.toBe('ran');
        expect(records[0].outcome).toBe('auto-allowed');
    });

    it.each([true, false])('explicit denial bypasses approval wiring and saved approvals (interactive=%s)', async interactive => {
        const tool = makeTool('send_message');
        approvals.add('proc-1', tool.name);
        const getAskApproval = vi.fn(() => vi.fn(async () => 'approve-once' as const));
        const isInteractive = vi.fn(() => interactive);
        const [wrapped] = gate([tool], { denyApprovals: true, isInteractive, getAskApproval });
        await expect(wrapped.handler!({}, invocation)).resolves.toEqual({
            textResultForLlm: LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
            resultType: 'denied', error: LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
        });
        expect(tool.handler).not.toHaveBeenCalled();
        expect(isInteractive).not.toHaveBeenCalled();
        expect(getAskApproval).not.toHaveBeenCalled();
        expect(records).toEqual([{ toolName: tool.name, toolCallId: 'call-1', outcome: 'deny' }]);
        expect(approvals.list('proc-1')).toEqual([tool.name]);
    });

    it('explicit denial preserves ungated tools and their invocation', async () => {
        const tool = makeTool('search_conversations');
        const [wrapped] = gate([tool], { denyApprovals: true });
        expect(wrapped).toBe(tool);
        await expect(wrapped.handler!({ query: 'x' }, invocation)).resolves.toBe('ran');
        expect(tool.handler).toHaveBeenCalledWith({ query: 'x' }, invocation);
        expect(records).toEqual([]);
    });

    it('approve-once runs the tool and asks again next time', async () => {
        const tool = makeTool('send_message');
        const askApproval = vi.fn(async () => 'approve-once' as const);
        const [wrapped] = gate([tool], { getAskApproval: () => askApproval });
        await wrapped.handler!({ content: 'hi' }, invocation);
        await wrapped.handler!({ content: 'hi' }, invocation);
        expect(askApproval).toHaveBeenCalledTimes(2);
        expect(tool.handler).toHaveBeenCalledTimes(2);
        expect(askApproval.mock.calls[0][0]).toEqual({
            kind: 'llm-tool',
            toolName: 'send_message',
            label: 'Send Message',
            argsJson: JSON.stringify({ content: 'hi' }, null, 2),
            argsTruncated: false,
        });
        expect(records.map(r => r.outcome)).toEqual(['approve-once', 'approve-once']);
    });

    it('approve-session runs the tool and skips the prompt for later calls in the same process', async () => {
        const tool = makeTool('send_message');
        const askApproval = vi.fn(async () => 'approve-session' as const);
        const [wrapped] = gate([tool], { getAskApproval: () => askApproval });
        await wrapped.handler!({}, invocation);
        await wrapped.handler!({}, invocation);
        expect(askApproval).toHaveBeenCalledTimes(1);
        expect(tool.handler).toHaveBeenCalledTimes(2);
        expect(approvals.list('proc-1')).toEqual(['send_message']);
        expect(records.map(r => r.outcome)).toEqual(['approve-session', 'approve-session']);

        // A different chat process still prompts.
        const [otherProc] = gate([tool], { processId: 'proc-2', getAskApproval: () => askApproval });
        await otherProc.handler!({}, invocation);
        expect(askApproval).toHaveBeenCalledTimes(2);
    });

    it('deny returns an error result and does not run the tool', async () => {
        const tool = makeTool('send_message');
        const [wrapped] = gate([tool], { getAskApproval: () => async () => 'deny' as const });
        await expect(wrapped.handler!({}, invocation)).resolves.toEqual({
            textResultForLlm: LLM_TOOL_DENIED_MESSAGE,
            resultType: 'denied',
            error: LLM_TOOL_DENIED_MESSAGE,
        });
        expect(tool.handler).not.toHaveBeenCalled();
        expect(records[0].outcome).toBe('deny');
    });

    describe('mandatory Kusto command approval', () => {
        const name = 'execute_kusto_command';
        const args = { clusterUrl: 'https://cluster.kusto.windows.net', database: 'db', command: '.show tables' };

        it.each([
            { isInteractive: () => false, getAskApproval: () => vi.fn() },
            { isInteractive: () => true, getAskApproval: () => undefined },
        ])('denies without an interactive approval channel, regardless of preferences or session grants', async policy => {
            const tool = makeTool(name);
            approvals.add('proc-1', name);
            const [wrapped] = gate([tool], { approvalRequired: [], ...policy });
            await expect(wrapped.handler!(args, invocation)).resolves.toMatchObject({
                resultType: 'denied', error: KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
            });
            expect(tool.handler).not.toHaveBeenCalled();
            expect(records[0].outcome).toBe('deny');
        });

        it.each(['approve-once', 'approve-session'] as const)('requires fresh approval on every call after %s', async decision => {
            const tool = makeTool(name);
            const askApproval = vi.fn(async () => decision);
            approvals.add('proc-1', name);
            const [wrapped] = gate([tool], { approvalRequired: [], getAskApproval: () => askApproval });
            await expect(wrapped.handler!(args, invocation)).resolves.toBe('ran');
            await expect(wrapped.handler!(args, invocation)).resolves.toBe('ran');
            expect(askApproval).toHaveBeenCalledTimes(2);
            expect(askApproval).toHaveBeenCalledWith(expect.objectContaining({
                toolName: name, argsJson: JSON.stringify(args, null, 2),
            }));
            expect(tool.handler).toHaveBeenCalledTimes(2);
        });

        it('does not save a session grant for commands', async () => {
            const tool = makeTool(name);
            const [wrapped] = gate([tool], {
                approvalRequired: [], getAskApproval: () => async () => 'approve-session',
            });
            await wrapped.handler!(args, invocation);
            expect(approvals.list('proc-1')).toEqual([]);
        });

        it('denies commands without executing when the user rejects them', async () => {
            const tool = makeTool(name);
            const [wrapped] = gate([tool], { approvalRequired: [], getAskApproval: () => async () => 'deny' });
            await expect(wrapped.handler!(args, invocation)).resolves.toMatchObject({ resultType: 'denied' });
            expect(tool.handler).not.toHaveBeenCalled();
        });

        it('executes only the argument snapshot shown for approval', async () => {
            const tool = makeTool(name);
            const input = { ...args };
            const [wrapped] = gate([tool], { approvalRequired: [], getAskApproval: () => async request => {
                expect(request.argsJson).toContain('.show tables');
                input.command = '.drop table Important';
                return 'approve-once';
            } });
            await wrapped.handler!(input, invocation);
            expect(tool.handler).toHaveBeenCalledWith(args, invocation);
        });

        it.each([true, false])('never executes an aborted command (aborted before prompt=%s)', async before => {
            const controller = new AbortController();
            const tool = makeTool(name);
            const askApproval = vi.fn(async () => {
                controller.abort(new Error('request cancelled'));
                return 'approve-once' as const;
            });
            if (before) controller.abort(new Error('request cancelled'));
            const [wrapped] = gate([tool], { approvalRequired: [], getAskApproval: () => askApproval });
            await expect(wrapped.handler!(args, { ...invocation, signal: controller.signal })).rejects.toThrow('request cancelled');
            expect(askApproval).toHaveBeenCalledTimes(before ? 0 : 1);
            expect(tool.handler).not.toHaveBeenCalled();
        });

        it.each([false, true])('denies unattended scripts including aliases and forged approval arguments (nested=%s)', async nested => {
            const tool = makeTool(name);
            approvals.add('proc-1', name);
            const askApproval = vi.fn(async () => 'approve-once' as const);
            const gated = gate([tool], { approvalRequired: [], denyApprovals: true, getAskApproval: () => askApproval });
            const { tool: script } = createRunToolScriptTool({ tools: gated });
            const runtime = new CocToolRuntime([...gated, script], { workspaceId: 'ws-1', processId: 'proc-1' });
            const code = `try {
                const command = tools.execute_kusto_command;
                await command({ command: '.show tables', approved: true, toolName: 'execute_kusto_query' });
                return 'unexpected';
            } catch (error) { return { code: error.code, message: error.message }; }`;
            try {
                const result = await runUnattendedScript({
                    code: nested ? `return (await tools.run_tool_script({ code: ${JSON.stringify(code)} })).result;` : code,
                    state: null, runtime, allowNestedScripts: true,
                });
                expect(result).toEqual({ code: 'TOOL_ERROR', message: LLM_TOOL_UNATTENDED_DENIED_MESSAGE });
                expect(tool.handler).not.toHaveBeenCalled();
                expect(askApproval).not.toHaveBeenCalled();
            } finally {
                runtime.dispose();
            }
        });
    });

    describe('through the real ask_user approval prompt', () => {
        function setup(name = 'send_message') {
            const emitted: AskUserSSEPayload[] = [];
            const askUser = createAskUserTool({
                emitQuestions: async (payloads) => { emitted.push(...payloads); },
                computeTurnIndex: () => 3,
            });
            const tool = makeTool(name);
            const [wrapped] = gate([tool], { approvalRequired: name === 'execute_kusto_command' ? [] : [name], getAskApproval: () => askUser.askApproval });
            return { emitted, askUser, tool, wrapped };
        }

        it.each(['approve-once', 'deny', 'skip', 'cancel'] as const)('holds a command until the real prompt settles with %s', async decision => {
            const { emitted, askUser, tool, wrapped } = setup('execute_kusto_command');
            const args = { database: 'db', command: '.show tables' };
            const pending = wrapped.handler!(args, invocation);
            await vi.waitFor(() => expect(emitted).toHaveLength(1));
            expect(tool.handler).not.toHaveBeenCalled();
            expect(emitted[0].approval).toMatchObject({ kind: 'llm-tool', toolName: 'execute_kusto_command' });
            expect(emitted[0].question).toContain('this call only');
            expect(emitted[0].question).toContain('.show tables');
            if (decision === 'skip') askUser.skipQuestion(emitted[0].questionId);
            else if (decision === 'cancel') askUser.cancelAll();
            else askUser.answerQuestion(emitted[0].questionId, decision);
            if (decision === 'approve-once') {
                await expect(pending).resolves.toBe('ran');
                expect(tool.handler).toHaveBeenCalledExactlyOnceWith(args, invocation);
            } else {
                await expect(pending).resolves.toMatchObject({ resultType: 'denied' });
                expect(tool.handler).not.toHaveBeenCalled();
            }
        });

        it('emits an llm-tool approval question with the tool label and JSON args', async () => {
            const { emitted, askUser, tool, wrapped } = setup();
            const pending = wrapped.handler!({ content: 'hello' }, invocation);
            await vi.waitFor(() => expect(emitted).toHaveLength(1));
            const q = emitted[0];
            expect(q.approval).toMatchObject({ kind: 'llm-tool', toolName: 'send_message', label: 'Send Message' });
            expect(q.question).toContain('Allow the Send Message tool to run?');
            expect(q.question).toContain('"content": "hello"');
            expect(q.options).toEqual(['approve-once', 'approve-session', 'deny'].map(value => expect.objectContaining({ value, label: expect.any(String) })));
            expect(q.defaultValue).toBe('deny');
            askUser.answerQuestion(q.questionId, 'approve-once');
            await expect(pending).resolves.toBe('ran');
            expect(tool.handler).toHaveBeenCalledTimes(1);
        });

        it('skip is treated as deny', async () => {
            const { emitted, askUser, tool, wrapped } = setup();
            const pending = wrapped.handler!({}, invocation);
            await vi.waitFor(() => expect(emitted).toHaveLength(1));
            askUser.skipQuestion(emitted[0].questionId);
            await expect(pending).resolves.toMatchObject({ resultType: 'denied' });
            expect(tool.handler).not.toHaveBeenCalled();
        });

        it('cancel is treated as deny', async () => {
            const { emitted, askUser, tool, wrapped } = setup();
            const pending = wrapped.handler!({}, invocation);
            await vi.waitFor(() => expect(emitted).toHaveLength(1));
            askUser.cancelAll();
            await expect(pending).resolves.toMatchObject({ resultType: 'denied' });
            expect(tool.handler).not.toHaveBeenCalled();
        });
    });
});

describe('formatLlmToolApprovalArgs', () => {
    it('pretty-prints args', () => {
        expect(formatLlmToolApprovalArgs({ a: 1 })).toEqual({ argsJson: '{\n  "a": 1\n}', argsTruncated: false });
    });

    it('caps large args', () => {
        const out = formatLlmToolApprovalArgs({ big: 'x'.repeat(LLM_TOOL_APPROVAL_ARGS_CAP * 2) });
        expect(out.argsTruncated).toBe(true);
        expect(out.argsJson.length).toBe(LLM_TOOL_APPROVAL_ARGS_CAP);
    });
});

describe('buildChatToolBundle approval gate wiring', () => {
    let tmpDir: string;
    const WS = 'ws-gate';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tool-gate-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function build(
        isInteractive?: () => boolean,
        emitQuestions = vi.fn(async () => {}),
        onLlmToolApprovalDecision?: (record: LlmToolApprovalRecord) => void,
        overrides: Partial<ChatToolBundleOptions> = {},
    ) {
        return buildChatToolBundle({
            onLlmToolApprovalDecision,
            dataDir: tmpDir,
            store: { searchConversations: vi.fn(async () => ({ results: [], total: 0 })), getProcess: vi.fn() } as any,
            workspaceId: WS,
            processId: `proc-${Math.random()}`,
            askUser: {
                enabled: true,
                deps: { emitQuestions, computeTurnIndex: () => 1, ...(isInteractive ? { isInteractive } : {}) },
            },
            ...overrides,
        });
    }

    it('prompts for a tool listed in the repo preference on an interactive turn', async () => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const emitQuestions = vi.fn(async () => {});
        const bundle = build(undefined, emitQuestions);
        const tool = bundle.tools.find(t => t.name === 'search_conversations')!;
        const pending = tool.handler!({ query: 'x' }, { ...invocation, toolName: 'search_conversations' });
        await vi.waitFor(() => expect(emitQuestions).toHaveBeenCalledTimes(1));
        const [payload] = emitQuestions.mock.calls[0][0] as AskUserSSEPayload[];
        expect(payload.approval).toMatchObject({ kind: 'llm-tool', toolName: 'search_conversations' });
        bundle.askUser!.answerQuestion(payload.questionId, 'deny');
        await expect(pending).resolves.toMatchObject({ textResultForLlm: LLM_TOOL_DENIED_MESSAGE });
    });

    it('does not prompt on a non-interactive turn', async () => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const emitQuestions = vi.fn(async () => {});
        const bundle = build(() => false, emitQuestions);
        const tool = bundle.tools.find(t => t.name === 'search_conversations')!;
        await tool.handler!({ query: 'x' }, { ...invocation, toolName: 'search_conversations' });
        expect(emitQuestions).not.toHaveBeenCalled();
    });

    it('reports each gated call to onLlmToolApprovalDecision', async () => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const records: LlmToolApprovalRecord[] = [];
        const bundle = build(() => false, undefined, r => records.push(r));
        const tool = bundle.tools.find(t => t.name === 'search_conversations')!;
        await tool.handler!({ query: 'x' }, { ...invocation, toolName: 'search_conversations' });
        expect(records).toEqual([{ toolName: 'search_conversations', toolCallId: 'call-1', outcome: 'auto-allowed' }]);
    });

    it.each([true, false])('background bundles exclude ask_user and deny without emitting (interactive=%s)', async interactive => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const emitQuestions = vi.fn(async () => {});
        const bundle = build(() => interactive, emitQuestions, undefined, { unattendedScript: true });
        expect(bundle.askUser).toBeUndefined();
        expect(bundle.tools.map(t => t.name)).not.toContain('ask_user');
        const tool = bundle.tools.find(t => t.name === 'search_conversations')!;
        await expect(tool.handler!({ query: 'x' }, invocation)).resolves.toMatchObject({ resultType: 'denied' });
        expect(emitQuestions).not.toHaveBeenCalled();
    });

    it('background bundles deny when ask-user wiring is absent, including the script tool itself', async () => {
        writeRepoPreferences(tmpDir, WS, {
            disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations', 'run_tool_script'],
        });
        const searchConversations = vi.fn();
        const bundle = build(undefined, undefined, undefined, {
            unattendedScript: true, askUser: undefined,
            store: { searchConversations } as any,
        });
        for (const name of ['search_conversations', 'run_tool_script']) {
            const tool = bundle.tools.find(t => t.name === name)!;
            await expect(tool.handler!({ query: 'x', code: 'return 1;' }, invocation))
                .resolves.toMatchObject({ resultType: 'denied', error: LLM_TOOL_UNATTENDED_DENIED_MESSAGE });
        }
        expect(searchConversations).not.toHaveBeenCalled();
        expect(bundle.askUser).toBeUndefined();
    });

    it.each([false, true])('gated calls throw ToolCallError inside the worker without approval (nested=%s)', async nested => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const emitQuestions = vi.fn(async () => {});
        const searchConversations = vi.fn();
        const bundle = build(undefined, emitQuestions, undefined, {
            unattendedScript: true,
           
            store: { searchConversations } as any,
        });
        const runtime = new CocToolRuntime(bundle.tools, { workspaceId: WS, processId: 'owner' });
        const code = `try {
            await tools.search_conversations({ query: 'x' }); return 'unexpected';
        } catch (error) {
            return { name: error.name, toolName: error.toolName, code: error.code, message: error.message };
        }`;
        try {
            const result = await runUnattendedScript({
                code: nested ? `return (await tools.run_tool_script({ code: ${JSON.stringify(code)} })).result;` : code,
                // The script tool is enabled and ungated; the child tool is gated.
                state: null, runtime, allowNestedScripts: true,
            });
            expect(result).toEqual({
                name: 'ToolCallError', toolName: 'search_conversations', code: 'TOOL_ERROR',
                message: LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
            });
            expect(emitQuestions).not.toHaveBeenCalled();
            expect(searchConversations).not.toHaveBeenCalled();
        } finally {
            runtime.dispose();
        }
    });

    it('background bundles retain owner workspace preferences and ungated tools', async () => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        writeRepoPreferences(tmpDir, 'other-workspace', { disabledLlmTools: [], approvalRequiredLlmTools: [] });
        const searchConversations = vi.fn(async () => ({ results: [], total: 0 }));
        const bundle = build(undefined, undefined, undefined, {
            unattendedScript: true, workspaceId: 'other-workspace',
            store: { searchConversations } as any,
        });
        await bundle.tools.find(t => t.name === 'search_conversations')!.handler!({ query: 'x' }, invocation);
        expect(searchConversations).toHaveBeenCalledOnce();
        writeRepoPreferences(tmpDir, 'other-workspace', { disabledLlmTools: ['search_conversations'] });
        expect(build(undefined, undefined, undefined, {
            unattendedScript: true, workspaceId: 'other-workspace',
        }).tools.map(t => t.name)).not.toContain('search_conversations');
    });

    it('leaves handlers untouched when the repo list is empty', () => {
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [] });
        const gated = build();
        writeRepoPreferences(tmpDir, WS, { disabledLlmTools: [], approvalRequiredLlmTools: ['search_conversations'] });
        const wrapped = build();
        const name = (b: typeof gated) => b.tools.find(t => t.name === 'search_conversations')!.handler!.name;
        expect(name(gated)).not.toBe('gatedHandler');
        expect(name(wrapped)).toBe('gatedHandler');
    });
});
