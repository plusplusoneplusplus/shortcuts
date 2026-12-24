/**
 * Tool scripts run by coc-server (COC_STORE_OWNER_TOOL_SCRIPTS=server) must do
 * what they do in Node: the suite of the Node runner runs against a
 * coc-server. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CocToolRuntime } from '../../src/agents/llm-tools/coc-tool-runtime';
import { runToolScript } from '../../src/agents/llm-tools/tool-script-runner';
import type { Tool, ToolEvent } from '../../src/agents/types';
import { toolScriptSuite } from '../agents/llm-tools/tool-script-suite';
import { rustFrontUnavailable, startFrontBesideStandIn, type StandInFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front tool scripts${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: StandInFront;
    beforeAll(async () => { front = await startFrontBesideStandIn({ COC_STORE_OWNER_TOOL_SCRIPTS: 'server' }); }, 30_000);
    afterAll(() => front.close());

    toolScriptSuite('a script', () => front.channel);

    it('fails, with its open calls, when coc-server goes away', async () => {
        const own = await startFrontBesideStandIn({ COC_STORE_OWNER_TOOL_SCRIPTS: 'server' });
        const events: ToolEvent[] = [];
        let called = () => {};
        const calling = new Promise<void>(resolve => { called = resolve; });
        const hang = { name: 'hang', description: '', parameters: { type: 'object', properties: {} },
            handler: () => { called(); return new Promise(() => {}); } } as Tool<unknown>;
        const pending = runToolScript({
            code: 'await tools.hang({});', runtime: new CocToolRuntime([hang]), scriptToolCallId: 's', depth: 1,
            front: own.channel, onToolEvent: event => events.push(event),
        });
        await calling;
        await own.close();
        expect((await pending).ok).toBe(false);
        expect(events.map(event => event.type)).toEqual(['tool-start', 'tool-failed']);
    }, 60_000);
});
