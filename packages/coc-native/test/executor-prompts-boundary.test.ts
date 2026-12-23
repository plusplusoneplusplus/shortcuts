/**
 * N-API boundary tests for the executor prompt text.
 *
 * `rust/core/tests/executor_prompts.rs` pins the Rust core against the
 * TypeScript it replaced (coc `server/executors/*`). This replays the same
 * golden through the `executor-prompts` wrapper with the arguments callers
 * pass (`Date` timestamps, whole turns and payloads), so the slimming the
 * wrapper does before crossing is checked too.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as prompts from '../src/executor-prompts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'executor_prompts', 'golden.json'), 'utf8'),
);

let root = '';
beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-prompts-boundary-')));
    for (const file of golden.files) {
        const p = path.join(root, ...file.path);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, file.text);
    }
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function toTs(value: any): any {
    if (typeof value === 'string') return value.split('<root>').join(root);
    if (Array.isArray(value)) return value.map(toTs);
    if (value && typeof value === 'object') {
        if ('$date' in value) return new Date(value.$date);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toTs(v)]));
    }
    return value;
}
function scrub(value: any): any {
    if (typeof value === 'string') return value.split(root).join('<root>').replace(/\\/g, '/');
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    return value;
}
const json = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const OPS: Record<string, (...args: any[]) => unknown> = {
    tagBlock: prompts.tagBlock,
    tagGuidanceSuffix: prompts.tagGuidanceSuffix,
    getTaskCompleteSummary: prompts.getTaskCompleteSummary,
    resolveReplyText: prompts.resolveReplyText,
    resolveContinuationMode: prompts.resolveContinuationMode,
    hasProviderCompaction: prompts.hasProviderCompaction,
    hasCompactionSince: prompts.hasCompactionSince,
    buildChatModeDirective: prompts.buildChatModeDirective,
    prependChatModeDirective: prompts.prependChatModeDirective,
    shouldInjectChatModeDirective: prompts.shouldInjectChatModeDirective,
    parseChatModeMarker: prompts.parseChatModeMarker,
    buildChatModeDisplayBlock: prompts.buildChatModeDisplayBlock,
    buildFollowUpChatModeDisplayBlock: prompts.buildFollowUpChatModeDisplayBlock,
    resolveFirstTurnDirectiveMode: prompts.resolveFirstTurnDirectiveMode,
    buildGlobalSystemPromptBlock: prompts.buildGlobalSystemPromptBlock,
    buildCodexAskUserDiscoveryBlock: prompts.buildCodexAskUserDiscoveryBlock,
    buildCodexDecisionToolsDiscoveryBlock: prompts.buildCodexDecisionToolsDiscoveryBlock,
    buildSourceLocationMarkdownLinkSystemMessage: (p: any) => prompts.buildSourceLocationMarkdownLinkSystemMessage(p)?.content,
    findContextFileSuffix: prompts.findContextFileSuffix,
    extractPrompt: prompts.extractPrompt,
    resolveSelectedSkillReferences: prompts.resolveSelectedSkillReferences,
    prependSelectedSkillsDirective: prompts.prependSelectedSkillsDirective,
};

describe('executor prompts golden', () => {
    it('answers every operation as the TypeScript did', () => {
        const failures: string[] = [];
        for (const c of golden.cases) {
            const actual = json(scrub(OPS[c.op](...toTs(c.args))));
            try {
                expect(actual).toEqual(c.out);
            } catch {
                failures.push(`${c.op} ${JSON.stringify(c.args)}: expected ${JSON.stringify(c.out)}, got ${JSON.stringify(actual)}`);
            }
        }
        expect(failures).toEqual([]);
    });

    it('builds the system messages the TypeScript built', async () => {
        for (const c of golden.systemMessage) {
            let builder = prompts.systemMessageBuilder();
            for (const [method, ...args] of c.calls) builder = (builder as any)[method](...toTs(args));
            expect(json(scrub(await builder.build())), JSON.stringify(c.calls)).toEqual(c.out);
        }
        for (const c of golden.chatTurnSystemMessage) {
            expect(json(scrub(await prompts.buildChatTurnSystemMessage(toTs(c.input)))), JSON.stringify(c.input)).toEqual(c.out);
        }
    });

    it('exports the constants the TypeScript exported', () => {
        expect(prompts.executorPromptConstants()).toMatchObject(golden.constants);
    });
});
