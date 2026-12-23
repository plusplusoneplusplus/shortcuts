/**
 * Freehand's model list and journal asked of coc-server
 * (`src/freehand-remote.ts`), against a stand-in channel. The real coc-server
 * answers in coc's `test/conformance/rust-front-acp-turns.conformance.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import { AcpChannelError } from '../src/acp-remote-turn';
import { listRemoteFreehandModels, openRemoteFreehandJournal } from '../src/freehand-remote';
import type { InternalChannelClient } from '../src/internal-channel';

function fakeChannel(answers: Record<string, unknown>) {
    const calls: unknown[] = [];
    const client = {
        call: async (area: string, op: string, body: unknown) => {
            calls.push([area, op, body]);
            if (!(op in answers)) throw new Error('refused');
            return answers[op];
        },
    } as unknown as InternalChannelClient;
    return { calls, channel: () => client };
}

const LAUNCH = { command: 'freehand', args: ['models'], cwd: '/w', env: { A: '1' } };

describe('Freehand in coc-server', () => {
    it('lists models, with this process\'s folder and environment unless given', async () => {
        const models = [{ id: 'm', name: 'M' }];
        const { calls, channel } = fakeChannel({ models: { models } });
        expect(await listRemoteFreehandModels(LAUNCH, channel)).toEqual(models);
        expect(await listRemoteFreehandModels({ command: 'freehand', args: ['models'] }, channel)).toEqual(models);
        expect(calls[0]).toEqual(['freehand', 'models', LAUNCH]);
        expect(calls[1]).toMatchObject(['freehand', 'models', { cwd: process.cwd(), env: { PATH: process.env.PATH } }]);
    });

    it('reads the journal from where it was opened', async () => {
        const { calls, channel } = fakeChannel({ journal_open: 7, usage: null, compactions: [] });
        const journal = await openRemoteFreehandJournal('/h', 's1', channel);
        expect(await journal!.usage(100)).toBeUndefined();
        expect(await journal!.compactions()).toEqual([]);
        expect(calls).toEqual([
            ['freehand', 'journal_open', { home: '/h', sessionId: 's1' }],
            ['freehand', 'usage', { home: '/h', sessionId: 's1', start: 7, tokenLimit: 100 }],
            ['freehand', 'compactions', { home: '/h', sessionId: 's1', start: 7 }],
        ]);
        expect(await openRemoteFreehandJournal('/h', '..', fakeChannel({ journal_open: null }).channel)).toBeUndefined();
    });

    it('tells a Freehand that failed from a coc-server that cannot be reached', async () => {
        const failed = listRemoteFreehandModels(LAUNCH, fakeChannel({ models: { error: 'spawn freehand ENOENT' } }).channel);
        await expect(failed).rejects.toThrow(/^spawn freehand ENOENT$/);
        await expect(failed).rejects.not.toBeInstanceOf(AcpChannelError);
        const refused = listRemoteFreehandModels(LAUNCH, fakeChannel({}).channel);
        await expect(refused).rejects.toBeInstanceOf(AcpChannelError);
        await expect(refused).rejects.toThrow('Freehand models could not run in coc-server (COC_TURN_OWNER_ACP=server): refused');
        await expect(openRemoteFreehandJournal('/h', 's1', fakeChannel({}).channel)).rejects.toBeInstanceOf(AcpChannelError);
    });
});
