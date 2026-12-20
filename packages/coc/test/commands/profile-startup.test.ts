import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COC_DEVTUNNEL_PROFILE } from '@plusplusoneplusplus/coc-native/devtunnel';
import { createProgram, EXIT_CODES } from '../../src/cli';

const mocks = vi.hoisted(() => ({
    createStore: vi.fn(() => ({})),
    setupLogging: vi.fn(() => ({ coc: { info: vi.fn() } })),
    createServer: vi.fn(),
}));

// Exercise the real Commander action and executeServe without a server, credentials or logs.
vi.mock('../../src/commands/queue', () => ({}));
vi.mock('../../src/commands/skills', () => ({}));
vi.mock('../../src/commands/plugins', () => ({}));
vi.mock('../../src/config', () => ({
    resolveConfig: () => ({ serve: {} }),
    setConfigFilePathOverride: vi.fn(),
    loadConfigFile: () => undefined,
    createProcessStore: mocks.createStore,
    configFilePathForDataDir: (dataDir: string) => path.join(dataDir, 'config.yaml'),
}));
vi.mock('../../src/server/logging/setup-server-logging', () => ({ setupServerLogging: mocks.setupLogging }));
vi.mock('../../src/server/index', () => ({ createExecutionServer: mocks.createServer }));

describe('coc serve JSON profile startup', () => {
    let tmp: string;
    let profileFile: string;
    let dataDir: string;
    let stderr: ReturnType<typeof vi.spyOn>;
    let exit: ReturnType<typeof vi.spyOn>;
    let sigint: NodeJS.SignalsListener[];
    let sigterm: NodeJS.SignalsListener[];

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-profile-'));
        profileFile = path.join(tmp, 'profile.json');
        dataDir = path.join(tmp, 'data');
        stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
        sigint = process.rawListeners('SIGINT') as NodeJS.SignalsListener[];
        sigterm = process.rawListeners('SIGTERM') as NodeJS.SignalsListener[];
        process.removeAllListeners('SIGINT');
        process.removeAllListeners('SIGTERM');
        vi.stubEnv('SHORTCUTS_PROFILE', '');
        vi.clearAllMocks();
        mocks.createServer.mockImplementation(async () => {
            setImmediate(() => process.emit('SIGINT', 'SIGINT'));
            return { url: 'http://127.0.0.1:4000', store: { getProcessCount: async () => 0 }, close: async () => ({}) };
        });
    });

    afterEach(() => {
        process.removeAllListeners('SIGINT');
        process.removeAllListeners('SIGTERM');
        for (const listener of sigint) process.on('SIGINT', listener);
        for (const listener of sigterm) process.on('SIGTERM', listener);
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function parseServe() {
        await createProgram().parseAsync(['node', 'coc', 'serve', '--data-dir', dataDir, '--no-open', '--no-color']);
    }

    it('passes the environment-selected JSON data through the actual serve parser', async () => {
        const profile = { ...COC_DEVTUNNEL_PROFILE, id: 'alternate', defaultTunnelSuffix: 'alternate' };
        fs.writeFileSync(profileFile, JSON.stringify(profile));
        vi.stubEnv('SHORTCUTS_PROFILE', path.relative(process.cwd(), profileFile));
        // Startup must pass the selected data, not a path that a later stage could re-read.
        mocks.createStore.mockImplementationOnce(() => {
            fs.writeFileSync(profileFile, '{invalid');
            return {};
        });
        await parseServe();
        expect(exit).toHaveBeenCalledWith(EXIT_CODES.SUCCESS);
        expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({ dataDir, devTunnelProfile: profile }));
        expect(process.env.SHORTCUTS_PROFILE).toBe(path.relative(process.cwd(), profileFile));
    });

    it('keeps built-in CoC as the default when no profile is selected', async () => {
        await parseServe();
        expect(exit).toHaveBeenCalledWith(EXIT_CODES.SUCCESS);
        expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({ devTunnelProfile: COC_DEVTUNNEL_PROFILE }));
    });

    it.each(['missing', 'malformed', 'version', 'capability', 'executable'])(
        'rejects a %s profile before logging, stores or data-directory creation', async kind => {
            if (kind === 'malformed') fs.writeFileSync(profileFile, '{invalid');
            if (kind === 'version') fs.writeFileSync(profileFile, JSON.stringify({ ...COC_DEVTUNNEL_PROFILE, version: 2 }));
            if (kind === 'capability') fs.writeFileSync(profileFile, JSON.stringify({ ...COC_DEVTUNNEL_PROFILE, pairing: { capability: 'unknown' } }));
            if (kind === 'executable') fs.writeFileSync(profileFile, JSON.stringify({ ...COC_DEVTUNNEL_PROFILE, command: 'must-not-run' }));
            vi.stubEnv('SHORTCUTS_PROFILE', profileFile);
            await parseServe();
            expect(exit).toHaveBeenCalledWith(EXIT_CODES.EXECUTION_ERROR);
            expect(mocks.setupLogging).not.toHaveBeenCalled();
            expect(mocks.createStore).not.toHaveBeenCalled();
            expect(mocks.createServer).not.toHaveBeenCalled();
            expect(fs.existsSync(dataDir)).toBe(false);
            const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
            expect(output).toContain('invalid Dev Tunnel profile');
            expect(output).not.toContain(profileFile);
            expect(output).not.toContain('must-not-run');
        },
    );

    it('preflights direct server startup before stores and forwards the selected profile to devices', () => {
        const source = fs.readFileSync(new URL('../../src/server/index.ts', import.meta.url), 'utf8');
        const startup = source.slice(source.indexOf('export async function createExecutionServer('));
        expect(startup.indexOf('selectDevTunnelProfile(')).toBeLessThan(startup.indexOf('new SqliteProcessStore('));
        expect(startup.indexOf('createDevTunnelRuntime(')).toBeLessThan(startup.indexOf('fs.mkdirSync('));
        expect(startup).toMatch(/devices: \{\s*profile: devTunnelProfile,/);
    });
});
