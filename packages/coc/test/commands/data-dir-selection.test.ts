import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../../src/cli';
import { getConfigFilePath, setConfigFilePathOverride } from '../../src/config';

const mocks = vi.hoisted(() => ({
    serve: vi.fn(async (_options: { dataDir?: string }) => 0),
    wipe: vi.fn(async (_options: { dataDir?: string }) => 0),
}));
vi.mock('../../src/commands/serve', () => ({ executeServe: mocks.serve }));
vi.mock('../../src/commands/wipe-data', () => ({ executeWipeData: mocks.wipe }));
vi.mock('../../src/commands/serve-front', () => ({ serveFrontBinary: () => undefined, serveThroughFront: vi.fn() }));

describe.each(['serve', 'admin wipe-data'])('%s data directory', command => {
    let tmp: string;
    let home: string;
    let envDir: string;
    let savedDir: string;
    let cliDir: string;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-data-selection-'));
        home = path.join(tmp, 'home');
        envDir = path.join(tmp, 'env');
        savedDir = path.join(tmp, 'saved');
        cliDir = path.join(tmp, 'cli');
        fs.mkdirSync(home);
        fs.mkdirSync(envDir);
        fs.mkdirSync(cliDir);
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        vi.stubEnv('COC_DATA_DIR', envDir);
        vi.stubEnv('COC_SERVE_RUST_FRONT', '');
        vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
        mocks.serve.mockClear();
        mocks.wipe.mockClear();
    });

    afterEach(() => {
        setConfigFilePathOverride(undefined);
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function run(args: string[] = []) {
        await createProgram().parseAsync(['node', 'coc', ...command.split(' '), ...args]);
        const mock = command === 'serve' ? mocks.serve : mocks.wipe;
        return mock.mock.calls[0][0] as { dataDir: string };
    }

    it('prefers the CLI folder over the saved setting and environment', async () => {
        fs.writeFileSync(path.join(cliDir, 'config.yaml'), `serve:\n  dataDir: ${JSON.stringify(savedDir)}\n`);
        expect((await run(['--data-dir', cliDir])).dataDir).toBe(cliDir);
        expect(getConfigFilePath()).toBe(path.join(cliDir, 'config.yaml'));
    });

    it('prefers the environment over a saved setting in that folder', async () => {
        fs.writeFileSync(path.join(envDir, 'config.yaml'), `serve:\n  dataDir: ${JSON.stringify(savedDir)}\n`);
        expect((await run()).dataDir).toBe(envDir);
        expect(getConfigFilePath()).toBe(path.join(envDir, 'config.yaml'));
    });

    it('uses the environment folder and its config when there is no saved setting', async () => {
        fs.writeFileSync(path.join(envDir, 'config.yaml'), 'model: from-environment\n');
        expect((await run()).dataDir).toBe(envDir);
        expect(getConfigFilePath()).toBe(path.join(envDir, 'config.yaml'));
    });

    it('uses the home default when no other folder is set', async () => {
        vi.stubEnv('COC_DATA_DIR', '');
        expect((await run()).dataDir).toBe(path.join(home, '.coc'));
        expect(getConfigFilePath()).toBe(path.join(home, '.coc', 'config.yaml'));
    });

    it('uses the saved setting when the environment is empty', async () => {
        vi.stubEnv('COC_DATA_DIR', '');
        fs.mkdirSync(path.join(home, '.coc'));
        fs.writeFileSync(path.join(home, '.coc', 'config.yaml'), `serve:\n  dataDir: ${JSON.stringify(savedDir)}\n`);
        expect((await run()).dataDir).toBe(savedDir);
        expect(getConfigFilePath()).toBe(path.join(home, '.coc', 'config.yaml'));
    });
});
