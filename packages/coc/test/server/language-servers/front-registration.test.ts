import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { LanguageServerHost } from '@plusplusoneplusplus/coc-native';
import { languageServersFrontRegistration } from '../../../src/server/language-servers/front-registration';

const session = { sessionId: 's1', status: 'ready' };

function registration(host: Partial<LanguageServerHost> | undefined) {
    const { events, queries } = languageServersFrontRegistration({ dataDir: 'data' }, () => host as LanguageServerHost | undefined);
    return { changed: events!['language-servers-changed'], query: queries!['language-servers'] };
}

describe('language servers for coc-server', () => {
    it('answers a repo\'s sessions, after a restart when asked for one', async () => {
        const host = { listStates: vi.fn(async () => [session]), retry: vi.fn(async (_repo: string, id: string) => id === 's1') };
        const { query } = registration(host as never);
        expect(await query({ repoId: 'r' })).toMatchObject({
            dataDir: path.resolve('data'), facts: { nodePath: process.execPath, homeDir: os.homedir() }, sessions: [session], retried: false,
        });
        expect(host.retry).not.toHaveBeenCalled();
        expect(await query({ repoId: 'r', retry: 's1' })).toMatchObject({ retried: true });
        expect(host.retry).toHaveBeenCalledWith('r', 's1');
        expect(host.retry.mock.invocationCallOrder[0]).toBeLessThan(host.listStates.mock.invocationCallOrder[1]);
        expect(await query({ repoId: 'r', retry: 's2' })).toMatchObject({ retried: false });
        expect(host.listStates).toHaveBeenCalledWith('r');
        expect(await query({})).toBeUndefined();
    });

    it('answers without sessions while there is no host', async () => {
        const { changed, query } = registration(undefined);
        expect(await query({ repoId: 'r', retry: 's1' })).toMatchObject({ sessions: null, retried: false });
        expect(() => changed.handle({ repoId: 'r' })).not.toThrow();
    });

    it('does not wait for the old processes after a save', () => {
        const configChanged = vi.fn(() => new Promise<void>(() => undefined));
        expect(registration({ configChanged }).changed.handle({ repoId: 'r' })).toBeUndefined();
        expect(configChanged).toHaveBeenCalledWith('r');
    });
});
