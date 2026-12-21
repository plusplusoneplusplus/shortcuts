/**
 * The ACP capability through the real compiled addon: one `AcpTurn` against
 * the mock agent the Rust core tests use, plus `probeAcpAgent`. The Rust core
 * covers the protocol details (`rust/core/src/acp/client/tests.rs`); this
 * checks the napi boundary: option shapes, output kinds, answers and errors.
 */

import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import { AcpTurn, type AcpTurnOptions, type AcpTurnOutput, definedEnv, loadNativeAcp, nativeAcpStatus, probeAcpAgent } from '../src/acp';

resetNativeAddonCache();
// Deliberately unguarded: a missing or stale binary fails the suite.
loadNativeAcp();

const MOCK_AGENT = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'acp_turn', 'mock-agent.mjs');

function options(extra: Partial<AcpTurnOptions> = {}, env: Record<string, string> = {}): AcpTurnOptions {
    return {
        // The whole environment: Node on Windows can't start without SystemRoot.
        agent: { command: process.execPath, args: [MOCK_AGENT], cwd: __dirname, env: { ...definedEnv(process.env), ...env } },
        cwd: __dirname,
        mcpServers: [],
        ...extra,
    };
}

/** Runs one turn to its end; `onAsk` answers permission requests. */
function runTurn(
    opts: AcpTurnOptions,
    prompt: string,
    onAsk?: (turn: AcpTurn, output: AcpTurnOutput) => void,
): Promise<AcpTurnOutput[]> {
    return new Promise(resolve => {
        const outputs: AcpTurnOutput[] = [];
        const turn: AcpTurn = new AcpTurn(opts, output => {
            outputs.push(output);
            if (output.kind === 'opened') turn.prompt(prompt);
            if (output.kind === 'permission') onAsk?.(turn, output);
            if (output.kind === 'ended' || output.kind === 'error') resolve(outputs);
        });
    });
}

const text = (outputs: AcpTurnOutput[]) => outputs.filter(o => o.kind === 'text').map(o => o.text).join('');

describe('ACP capability', () => {
    it('reports itself loaded', () => {
        expect(nativeAcpStatus().loaded).toBe(true);
    });

    it('runs a turn and streams the reply', async () => {
        const outputs = await runTurn(options(), 'hello');
        expect(outputs[0]).toMatchObject({ kind: 'opened' });
        expect(outputs[0].sessionId).toBeTruthy();
        expect(text(outputs)).toContain('Echo: hello');
        expect(outputs.at(-1)).toMatchObject({ kind: 'ended', stopReason: 'end_turn' });
    });

    it('reports tool calls', async () => {
        const outputs = await runTurn(options(), 'TOOL');
        const kinds = outputs.map(o => o.kind);
        expect(kinds).toContain('toolStart');
        expect(kinds).toContain('toolCompleted');
        const start = outputs.find(o => o.kind === 'toolStart');
        expect(start?.toolCallId).toBeTruthy();
        expect(start?.toolName).toBeTruthy();
    });

    it('reports a failed tool with its message', async () => {
        const outputs = await runTurn(options(), 'TOOLFAIL');
        expect(outputs.find(o => o.kind === 'toolFailed')?.message).toBeTruthy();
    });

    it('passes a permission answer back to the agent', async () => {
        const outputs = await runTurn(options(), 'PERMISSION', (turn, ask) => {
            expect(ask.request).toBeTruthy();
            turn.answer(ask.ask!, { approved: true, lasting: false });
        });
        expect(text(outputs)).toContain('permission:yes');
        expect(outputs.at(-1)?.kind).toBe('ended');
    });

    it('reports a prompt error', async () => {
        const outputs = await runTurn(options(), 'ERROR');
        const last = outputs.at(-1)!;
        expect(last.kind).toBe('error');
        expect(last.message).toContain('mock failure');
    });

    it('reports an agent crash', async () => {
        const outputs = await runTurn(options(), 'CRASH');
        expect(outputs.at(-1)?.kind).toBe('error');
    });

    it('refuses a strict resume without loadSession', async () => {
        const outputs = await runTurn(options({ sessionId: 'old', strictResume: true }, { MOCK_ACP_NO_LOAD: '1' }), 'hi');
        expect(outputs.at(-1)).toMatchObject({ kind: 'error', noLoadSession: true });
    });

    it('cancels a hanging turn', async () => {
        const outputs = await new Promise<AcpTurnOutput[]>(resolve => {
            const seen: AcpTurnOutput[] = [];
            const turn: AcpTurn = new AcpTurn(options(), output => {
                seen.push(output);
                if (output.kind === 'opened') {
                    turn.prompt('HANG');
                    setTimeout(() => turn.cancel(), 200);
                }
                if (output.kind === 'ended' || output.kind === 'error') resolve(seen);
            });
        });
        expect(outputs.at(-1)).toMatchObject({ kind: 'ended', stopReason: 'cancelled' });
    });

    it('fails to start a missing binary', async () => {
        const outputs = await runTurn({ ...options(), agent: { command: path.join(__dirname, 'no-such-acp-agent'), args: [], env: {} } }, 'hi');
        expect(outputs.at(-1)?.kind).toBe('error');
        expect(outputs.at(-1)?.message).toBeTruthy();
    });

    it('probes a working agent', async () => {
        await expect(probeAcpAgent(options().agent, 10_000)).resolves.toBeUndefined();
    });

    it('rejects a probe of a missing binary', async () => {
        await expect(probeAcpAgent({ command: path.join(__dirname, 'no-such-acp-agent'), args: [], env: {} }, 10_000)).rejects.toThrow();
    });

    it('rejects a probe of an unsupported protocol', async () => {
        await expect(probeAcpAgent(options({}, { MOCK_ACP_PROTOCOL: '99' }).agent, 10_000)).rejects.toThrow(/protocol version 99/);
    });
});
