import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createProgram } from '../../src/cli';
import { setConfigFilePathOverride } from '../../src/config';

const server = vi.hoisted(() => vi.fn(async (options: { dataDir: string; store: { close: () => void } }) => ({
    url: 'http://127.0.0.1:4000',
    store: { getProcessCount: async () => { setImmediate(() => process.emit('SIGINT', 'SIGINT')); return 0; } },
    close: async () => { options.store.close(); return { drainOutcome: 'completed' }; },
})));
vi.mock('../../src/server/index', () => ({ createExecutionServer: server }));
vi.mock('../../src/commands/serve-front', () => ({ serveFrontBinary: () => undefined, serveThroughFront: vi.fn() }));

describe.each(['serve', 'admin wipe-data', 'admin compact-db'])('%s copied config safety', command => {
    let tmp: string;
    let envDir: string;
    let otherDir: string;
    let otherDb: Buffer;
    let stderr: ReturnType<typeof vi.spyOn>;
    let sigint: NodeJS.SignalsListener[];
    let sigterm: NodeJS.SignalsListener[];

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-data-safety-'));
        const home = path.join(tmp, 'home');
        envDir = path.join(tmp, 'selected');
        otherDir = path.join(tmp, 'other');
        for (const dir of [home, envDir, otherDir]) fs.mkdirSync(dir);
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        vi.stubEnv('COC_DATA_DIR', envDir);
        vi.stubEnv('COC_SERVE_RUST_FRONT', '');
        fs.writeFileSync(path.join(envDir, 'config.yaml'), `serve:\n  dataDir: ${JSON.stringify(otherDir)}\n`);
        for (const dir of [envDir, otherDir]) {
            const store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
            await store.addProcess({
                id: 'p1', type: 'clarification', promptPreview: 'test', fullPrompt: 'test', status: 'completed', startTime: new Date(),
            });
            store.close();
            fs.writeFileSync(path.join(dir, 'preferences.json'), '{"sentinel":true}');
        }
        otherDb = fs.readFileSync(path.join(otherDir, 'processes.db'));
        stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
        server.mockClear();
        sigint = process.rawListeners('SIGINT') as NodeJS.SignalsListener[];
        sigterm = process.rawListeners('SIGTERM') as NodeJS.SignalsListener[];
        process.removeAllListeners('SIGINT');
        process.removeAllListeners('SIGTERM');
    });

    afterEach(() => {
        setConfigFilePathOverride(undefined);
        process.removeAllListeners('SIGINT');
        process.removeAllListeners('SIGTERM');
        for (const listener of sigint) process.on('SIGINT', listener);
        for (const listener of sigterm) process.on('SIGTERM', listener);
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('operates on the environment folder and leaves the saved folder untouched', async () => {
        const args = command === 'admin wipe-data' ? ['--confirm'] : command === 'serve' ? ['--no-open'] : [];
        await createProgram().parseAsync(['node', 'coc', ...command.split(' '), ...args]);
        expect(process.exit).toHaveBeenCalledWith(0);
        if (command === 'serve') {
            expect(server).toHaveBeenCalledWith(expect.objectContaining({ dataDir: envDir }));
        } else {
            expect(stderr.mock.calls.map(call => String(call[0])).join('')).toContain(envDir);
        }
        if (command === 'admin wipe-data') {
            expect(fs.existsSync(path.join(envDir, 'preferences.json'))).toBe(false);
        }
        expect(fs.readFileSync(path.join(otherDir, 'processes.db'))).toEqual(otherDb);
        expect(fs.readFileSync(path.join(otherDir, 'preferences.json'), 'utf8')).toBe('{"sentinel":true}');
    });
});
