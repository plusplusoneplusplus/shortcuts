/**
 * N-API boundary tests for the executors' policies.
 *
 * `rust/core/tests/executor_policies.rs` pins the Rust core against the
 * TypeScript it replaced (coc `server/executors/{tool-call-ledger,
 * chat-image-policy,chat-turn-policy-resolver,llm-tool-approval-gate}.ts`).
 * This replays the same golden through the `executor-policies` wrapper, so
 * the timeline slimming, attachment crossing and JSON shapes are checked too.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as policies from '../src/executor-policies';
import { getClaudeContextWindow } from '../src/agent-rules';
import { nativeCompactionOptions } from '../src/processes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'executor_policies', 'golden.json'), 'utf8'),
);

let root = '';
beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-policies-boundary-')));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('tool-call ledger', () => {
    it('lists what the TypeScript listed', async () => {
        for (const c of golden.ledger) {
            const ledger = policies.createToolCallLedger({
                getLiveTimeline: () => c.live,
                getStoredTurns: async () => (c.stored ?? []).map((timeline: unknown) => ({ timeline })),
            });
            const entries = await ledger.list({ excludeId: c.excludeId ?? undefined, scope: c.stored ? 'any' : 'current' });
            // Callers stringify entries, so key order counts.
            expect(JSON.stringify(entries)).toBe(JSON.stringify(c.out));
        }
    });

    it('does not read stored turns for the current scope', async () => {
        let reads = 0;
        const ledger = policies.createToolCallLedger({
            getLiveTimeline: () => undefined,
            getStoredTurns: async () => { reads++; return []; },
        });
        expect(await ledger.list({ scope: 'current' })).toEqual([]);
        expect(reads).toBe(0);
    });
});

describe('chat image policy', () => {
    it('keeps the failure texts in their old key order', () => {
        expect(JSON.stringify(policies.CHAT_IMAGE_FAILURE_TEXT)).toBe(JSON.stringify(golden.failureText));
        expect(policies.CHAT_IMAGE_FAILURE_TEXT.storage).toBe(golden.failureText.storage);
    });

    it('picks the image attachments, keeping the caller objects', () => {
        for (const c of golden.imageIndexes) {
            const out = policies.getChatImageAttachments(c.attachments);
            expect(out.map(a => c.attachments.indexOf(a))).toEqual(c.out);
        }
        expect(policies.getChatImageAttachments(undefined)).toEqual([]);
    });

    it('refuses Copilot models as the TypeScript did', () => {
        for (const c of golden.copilotModel) {
            let kind: string | null = null;
            try {
                policies.assertCopilotImageModel(c.modelId ?? undefined, c.model ?? undefined);
            } catch (error) {
                kind = Object.entries(golden.failureText).find(([, text]) => text === (error as Error).message)![0];
            }
            expect(kind).toBe(c.out);
        }
    });

    it('cleans temp folders as the TypeScript did', () => {
        golden.cleanup.forEach((c: any, i: number) => {
            const base = path.join(root, `cleanup-${i}`);
            const dir = path.join(base, 'upload');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(base, 'keep.png'), 'x');
            for (const f of c.files as string[]) {
                if (f.endsWith('/')) fs.mkdirSync(path.join(dir, f), { recursive: true });
                else fs.writeFileSync(path.join(dir, f), 'x');
            }
            if (c.missing) fs.rmSync(dir, { recursive: true });
            const warned = policies.cleanupChatImageTempDir(c.noTempDir ? undefined : dir,
                (c.attachments as string[]).map(a => ({ type: 'file', path: path.join(dir, a) })), c.images);
            expect(warned).toBe(c.warned);
            const remaining: string[] = [];
            const walk = (rel: string) => {
                for (const name of fs.readdirSync(path.join(base, rel)).sort()) {
                    const r = rel ? `${rel}/${name}` : name;
                    if (fs.statSync(path.join(base, r)).isDirectory()) { remaining.push(`${r}/`); walk(r); } else remaining.push(r);
                }
            };
            walk('');
            expect(remaining).toEqual(c.remaining);
        });
    });
});

describe('turn reasoning policy', () => {
    it('resolves as the TypeScript did', () => {
        for (const c of golden.policy) {
            const out = policies.resolveTurnReasoning(c.input);
            expect(JSON.stringify(out)).toBe(JSON.stringify(c.out));
        }
    });

    it('reads persisted efforts as the TypeScript did', () => {
        for (const c of golden.persisted) {
            expect(policies.persistedReasoningEffort(c.provider, c.modelId ?? undefined, c.models ?? undefined) ?? null).toBe(c.out);
        }
    });

    it('reads the saved preference only without a fixed or explicit effort', () => {
        expect(policies.turnReasoningReadsPersistedEffort({ modelId: 'm', requestedEffort: undefined })).toBe(true);
        expect(policies.turnReasoningReadsPersistedEffort({ modelId: 'm', requestedEffort: '' })).toBe(true);
        expect(policies.turnReasoningReadsPersistedEffort({ modelId: 'm', requestedEffort: 'high' })).toBe(false);
        expect(policies.turnReasoningReadsPersistedEffort({ modelId: 'm', requestedEffort: undefined, lowestEffort: true })).toBe(false);
        expect(policies.turnReasoningReadsPersistedEffort({ modelId: undefined, requestedEffort: undefined })).toBe(false);
    });

    it('throws refusals with the old error shape', () => {
        const err = policies.reasoningSelectionError('nope');
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe('nope');
        expect((err as Error & { code?: string }).code).toBe('InvalidArg');
    });
});

describe('LLM tool approval gate rules', () => {
    it('keeps the old texts and limits', () => {
        expect(policies.llmToolApprovalConstants()).toEqual(golden.gateConstants);
    });

    it('gates the tools the TypeScript gated', () => {
        for (const c of golden.gated) {
            const gated = policies.gatedLlmTools(c.approvalRequired, c.tools);
            expect((c.tools as string[]).filter(t => gated.has(t))).toEqual(c.gated);
        }
    });

    it('labels approval cards as the TypeScript did', () => {
        for (const c of golden.labels) expect(policies.llmToolApprovalLabel(c.tool)).toBe(c.label);
    });
});

describe('native compaction context window', () => {
    const metadata = { autoCompact: { enabled: true, thresholdTokens: 150_000, updatedAt: '2026-01-01T00:00:00.000Z' } };

    it('stands in for a token limit the process has not reported', () => {
        expect(nativeCompactionOptions('claude', { metadata }, {}, 200_000))
            .toEqual({ environmentVariables: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75' } });
        expect(nativeCompactionOptions('claude', { metadata }, {})).toEqual({});
    });

    it('knows Claude Code windows before the CLI reports one', () => {
        expect(getClaudeContextWindow('sonnet[1m]')).toBe(1_000_000);
        expect(getClaudeContextWindow('opus')).toBe(200_000);
        expect(getClaudeContextWindow(undefined)).toBe(200_000);
    });

    it('never overrides a reported token limit', () => {
        expect(nativeCompactionOptions('claude', { metadata, tokenLimit: 1_000_000 }, {}, 200_000))
            .toEqual({ environmentVariables: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '15' } });
    });
});
