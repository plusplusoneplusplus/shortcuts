import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { kustoFrontRegistration } from '../../../src/server/kusto/front-registration';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';

describe('what coc-server asks while it runs Kusto queries', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-kusto-front-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    const build = (kusto: object, refusal?: string) => {
        const kustoOwnerRefusal = vi.fn(async () => refusal);
        const { queries } = kustoFrontRegistration({ dataDir, config: () => ({ kusto }) as never, canvases: { kustoOwnerRefusal } });
        return { ask: (name: string, body: object = {}) => queries![name](body as never), kustoOwnerRefusal };
    };

    it('says whether Kusto is on and which Azure CLI account reads it', async () => {
        const azureCli = { subscription: 's' };
        expect(await build({ enabled: true, azureCli }).ask('kusto-settings')).toEqual({ enabled: true, azureCli });
        expect(await build({}).ask('kusto-settings')).toMatchObject({ enabled: false });
    });

    it('says whether the canvas of a chat may run', async () => {
        writeRepoPreferences(dataDir, 'ws', { disabledLlmTools: [] });
        const { ask, kustoOwnerRefusal } = build({ enabled: true });
        const free = await ask('kusto-run', { repoId: 'ws', chatId: 'c' });
        expect(free).toEqual({ enabled: true, azureCli: undefined, refused: undefined, denied: undefined });
        expect(kustoOwnerRefusal).toHaveBeenCalledWith({ workspaceId: 'ws', processId: 'c' });
        await ask('kusto-run', { repoId: 'ws', chatId: '' });
        expect(kustoOwnerRefusal).toHaveBeenLastCalledWith({ workspaceId: 'ws', processId: undefined });
        expect(await ask('kusto-run', {})).toBeUndefined();
        expect(await build({ enabled: true }, 'gone').ask('kusto-run', { repoId: 'ws' })).toMatchObject({ refused: 'gone' });
    });

    it('denies a query that is off for the repo or needs somebody to approve it', async () => {
        const denied = async () => (await build({ enabled: true }).ask('kusto-run', { repoId: 'ws', chatId: 'c' }) as { denied?: string }).denied;
        writeRepoPreferences(dataDir, 'ws', { disabledLlmTools: ['execute_kusto_query'] });
        expect(await denied()).toContain('turned off for this repo');
        writeRepoPreferences(dataDir, 'ws', { disabledLlmTools: [], approvalRequiredLlmTools: ['execute_kusto_query'] });
        expect(await denied()).toBeTruthy();
    });
});
