/**
 * Tool scripts in coc-server's own engine (`script_engine.rs`), which a server
 * archive uses because it has no Node: the suite of the Node runner must pass
 * there too. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CocToolRuntime } from '../../src/agents/llm-tools/coc-tool-runtime';
import type { ToolScriptFrontChannel } from '../../src/agents/llm-tools/front-tool-script';
import { runToolScript } from '../../src/agents/llm-tools/tool-script-runner';
import type { Tool } from '../../src/agents/types';
import { toolScriptSuite } from '../agents/llm-tools/tool-script-suite';
import { rustFrontUnavailable, startFrontBesideStandIn, type StandInFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

describe.skipIf(why !== undefined)(`Rust front's own tool scripts${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: StandInFront;
    beforeAll(async () => { front = await startFrontBesideStandIn({ COC_STORE_OWNER_TOOL_SCRIPTS: 'server' }); }, 30_000);
    afterAll(() => front.close());

    /** The channel to coc-server, without naming a Node for the script. */
    const channel = (): ToolScriptFrontChannel => ({
        call: (...args) => front.channel.call(...args),
        stream: (store, op, body, ...rest) =>
            front.channel.stream(store, op, op === 'run' ? { ...body as object, node: undefined, env: undefined } : body, ...rest),
    });

    toolScriptSuite('a script', channel);

    const echo = { name: 'echo', description: '', parameters: { type: 'object', properties: {} },
        handler: async (args: unknown) => JSON.stringify(args) } as Tool<unknown>;
    const run = (code: string) => runToolScript({
        code, runtime: new CocToolRuntime([echo]), scriptToolCallId: 's', depth: 1, front: channel(),
    });

    it('runs in QuickJS, whose only missing part of the language is Intl', async () => {
        expect((await run(`return [typeof Intl, new Date(0).toISOString(), [3, 1].toSorted(), 'a-b'.match(/(?<x>\\w)-/u).groups.x];`)).result)
            .toEqual(['undefined', '1970-01-01T00:00:00.000Z', [1, 3], 'a']);
    });

    it('sends arguments as Node does', async () => {
        const result = await run(`
            const shared = { n: 1 };
            class Point { constructor() { this.x = 1; } get y() { return 2; } }
            const sent = await tools.echo({ at: new Date(0), map: new Map([[1, 2]]), point: new Point(), twice: [shared, shared],
                none: undefined, bad: NaN, holes: [, 1], toJSON: 'data', ['__proto__']: 'own' });
            const refused = [];
            const cycle = {}; cycle.self = cycle;
            for (const value of [cycle, 1n, tools.echo({}), Symbol('s')]) {
                await tools.echo({ value }).catch(error => refused.push(error.code + ' ' + error.message.startsWith('Arguments for echo must be plain data: ')));
            }
            return { sent: JSON.stringify(sent), refused };
        `);
        expect(result.result).toEqual({
            sent: '{"at":"1970-01-01T00:00:00.000Z","map":{},"point":{"x":1},"twice":[{"n":1},{"n":1}],"bad":null,"holes":[null,1],"toJSON":"data","__proto__":"own"}',
            refused: Array(4).fill('TOOL_ERROR true'),
        });
    });

    it('ends a script whose promise fails with nobody waiting for it', async () => {
        expect(await run(`Promise.reject(new TypeError('left alone')); await new Promise(() => {});`))
            .toMatchObject({ ok: false, error: { name: 'TypeError', message: 'left alone' } });
        expect((await run(`const late = Promise.reject(1); try { await late; } catch (e) { return e; }`)).result).toBe(1);
    });

    it('makes no code from strings', async () => {
        const result = await run(`
            const makers = [() => eval('1'), () => Function('return 1'), () => new (async () => {}).constructor('return 1'),
                () => (function* () {}).constructor('return 1'), () => (0, eval)('1')];
            return makers.map(make => { try { make(); return 'made'; } catch (e) { return e.name; } }).concat((() => {}) instanceof Function);
        `);
        expect(result.result).toEqual([...Array(5).fill('EvalError'), true]);
    });

    it('answers endless recursion with an error a script can catch', async () => {
        expect((await run(`const deep = () => deep() + 1; try { deep(); } catch (e) { return e instanceof Error; }`)).result).toBe(true);
    });
});
