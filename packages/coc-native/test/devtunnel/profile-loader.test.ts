import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDevTunnelProfile } from '../../src/devtunnel/profile';
import { loadDevTunnelProfile, selectDevTunnelProfile } from '../../src/devtunnel/profile-loader';
import { COC_DEVTUNNEL_PROFILE } from '../../src/devtunnel/profiles/coc';
import builtInJson from '../../src/devtunnel/profiles/coc.json';

const temporaryDirectories: string[] = [];
const fixture = () => structuredClone(builtInJson);
function temporaryFile(contents: string | Buffer, name = 'profile.json'): string {
    const directory = mkdtempSync(path.join(tmpdir(), 'devtunnel-profile-'));
    temporaryDirectories.push(directory);
    const fileName = path.join(directory, name);
    writeFileSync(fileName, contents);
    return fileName;
}
afterEach(() => {
    vi.unstubAllEnvs();
    for (const directory of temporaryDirectories.splice(0)) { rmSync(directory, { recursive: true, force: true }); }
});

describe('declarative Dev Tunnel profiles', () => {
    it('preserves the exact built-in defaults as JSON without executable pairing data', () => {
        expect(COC_DEVTUNNEL_PROFILE).toEqual({
            version: 1, id: 'coc', preferenceFileName: 'desktop-devtunnel.json', defaultTunnelSuffix: 'coc',
            cliFallbackDirectory: ['.coc', 'bin'],
            environment: {
                tunnelId: 'COC_DEVTUNNEL_ID', tunnelUrl: 'COC_DEVTUNNEL_URL', cliTimeout: 'COC_DEVTUNNEL_CLI_TIMEOUT_SEC',
                urlTimeout: 'COC_DEVTUNNEL_URL_TIMEOUT', restartInterval: 'COC_DEVTUNNEL_RESTART_INTERVAL_HOURS',
                livenessInterval: 'COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC',
            },
            pairing: { capability: 'coc' },
        });
        const source = fileURLToPath(new URL('../../src/devtunnel/profiles/coc.json', import.meta.url));
        expect(loadDevTunnelProfile(source)).toEqual(COC_DEVTUNNEL_PROFILE);
        expect(JSON.parse(JSON.stringify(COC_DEVTUNNEL_PROFILE))).toEqual(builtInJson);
    });

    it('returns a fresh deeply frozen snapshot without freezing or mutating input', () => {
        const raw = fixture(), before = fixture();
        const parsed = parseDevTunnelProfile(raw);
        expect(raw).toEqual(before);
        expect(parsed).not.toBe(raw);
        expect(parsed.environment).not.toBe(raw.environment);
        expect(parsed.pairing).not.toBe(raw.pairing);
        expect(parsed.cliFallbackDirectory).not.toBe(raw.cliFallbackDirectory);
        for (const value of [parsed, parsed.environment, parsed.pairing, parsed.cliFallbackDirectory]) {
            expect(Object.isFrozen(value)).toBe(true);
        }
        expect(Object.isFrozen(raw)).toBe(false);
        raw.environment.tunnelId = 'CHANGED_ID'; raw.cliFallbackDirectory[0] = '.changed';
        expect(parsed).toEqual(before);
        expect(builtInJson).toEqual(before);
    });

    it('validates capability names as data without importing a module or requiring registration', () => {
        const raw = fixture(); raw.pairing.capability = 'host-provided';
        expect(parseDevTunnelProfile(raw).pairing).toEqual({ capability: 'host-provided' });
    });

    it.each([undefined, null, [], true, 1, 'profile', new Date(), new (class {})()])('rejects non-JSON object input %#', raw => {
        expect(() => parseDevTunnelProfile(raw)).toThrow('Invalid Dev Tunnel profile.');
    });

    it('requires every key and rejects unknown keys recursively including executable and secret data', () => {
        for (const scope of ['root', 'environment', 'pairing'] as const) {
            const baseline = fixture();
            const source = scope === 'root' ? baseline : baseline[scope];
            for (const key of Object.keys(source)) {
                const raw = fixture(), target = (scope === 'root' ? raw : raw[scope]) as Record<string, unknown>;
                delete target[key];
                expect(() => parseDevTunnelProfile(raw)).toThrow('Invalid Dev Tunnel profile.');
            }
            for (const key of ['script', 'import', 'token', '__proto__']) {
                const raw = fixture(), target = scope === 'root' ? raw : raw[scope];
                Object.defineProperty(target, key, { value: 'private-input-marker', enumerable: true });
                expect(() => parseDevTunnelProfile(raw)).toThrow('Invalid Dev Tunnel profile.');
            }
        }
    });

    it.each([0, 2, '1', null, NaN, Infinity])('requires schema version 1 (%s)', version => {
        expect(() => parseDevTunnelProfile({ ...fixture(), version })).toThrow('Invalid Dev Tunnel profile.');
    });

    it.each(['', 'Upper', '-leading', '../path', 'module.js', 'a'.repeat(65)])('rejects invalid identifiers and capabilities (%s)', value => {
        expect(() => parseDevTunnelProfile({ ...fixture(), id: value })).toThrow();
        expect(() => parseDevTunnelProfile({ ...fixture(), pairing: { capability: value } })).toThrow();
    });

    it.each(['', '.', '..', '../prefs.json', 'folder/prefs.json', 'folder\\prefs.json', 'C:prefs.json',
        'prefs.json:stream', 'prefs\u0000.json', 'prefs\n.json', ' prefs.json', 'prefs.json ', 'prefs.', 'CON.json', 'a'.repeat(129)])(
        'rejects unsafe preference basenames and fallback directory segments (%s)', value => {
            expect(() => parseDevTunnelProfile({ ...fixture(), preferenceFileName: value })).toThrow();
            expect(() => parseDevTunnelProfile({ ...fixture(), cliFallbackDirectory: ['.coc', value] })).toThrow();
        },
    );

    it.each(['', '-slug', 'slug-', 'two--parts', 'Upper', 'a/b', 'a'.repeat(64)])('rejects unsafe suffixes (%s)', value => {
        expect(() => parseDevTunnelProfile({ ...fixture(), defaultTunnelSuffix: value })).toThrow();
    });

    it('bounds arrays and rejects non-data properties without invoking getters', () => {
        for (const cliFallbackDirectory of [[], new Array(2), Array(17).fill('segment'), '.coc/bin']) {
            expect(() => parseDevTunnelProfile({ ...fixture(), cliFallbackDirectory })).toThrow();
        }
        const getter = vi.fn(() => { throw new Error('private-input-marker'); });
        const raw = fixture(); Object.defineProperty(raw, 'id', { get: getter, enumerable: true });
        expect(() => parseDevTunnelProfile(raw)).toThrow('Invalid Dev Tunnel profile.');
        const directory = ['.coc']; Object.defineProperty(directory, '0', { get: getter, enumerable: true });
        expect(() => parseDevTunnelProfile({ ...fixture(), cliFallbackDirectory: directory })).toThrow();
        expect(getter).not.toHaveBeenCalled();
        expect(() => parseDevTunnelProfile(Object.assign(fixture(), { [Symbol('extra')]: true }))).toThrow();
        expect(() => parseDevTunnelProfile({ ...fixture(), environment: Object.create(fixture().environment) })).toThrow();
    });

    it('requires bounded distinct environment variable names, not values or PATH aliases', () => {
        for (const tunnelId of ['', '1NAME', 'NAME=value', 'token.value', 'NAME VALUE', 'PATH', 'Path', 'a'.repeat(129)]) {
            expect(() => parseDevTunnelProfile({ ...fixture(), environment: { ...fixture().environment, tunnelId } })).toThrow();
        }
        const raw = fixture(); raw.environment.tunnelUrl = raw.environment.tunnelId.toLowerCase();
        expect(() => parseDevTunnelProfile(raw)).toThrow();
        expect(parseDevTunnelProfile({ ...fixture(), environment: { ...fixture().environment, tunnelId: '_APP_ID_1' } }).environment.tunnelId).toBe('_APP_ID_1');
    });
});

describe('profile JSON loading and selection', () => {
    it('loads real UTF-8 files, optional BOM and relative paths', () => {
        for (const prefix of ['', '﻿']) {
            const fileName = temporaryFile(prefix + JSON.stringify(fixture()));
            expect(loadDevTunnelProfile(fileName)).toEqual(COC_DEVTUNNEL_PROFILE);
            expect(loadDevTunnelProfile(path.relative(process.cwd(), fileName))).toEqual(COC_DEVTUNNEL_PROFILE);
        }
    });

    it('accepts at most 64 KiB without silently truncating input', () => {
        const json = JSON.stringify(fixture());
        expect(loadDevTunnelProfile(temporaryFile(json.padEnd(64 * 1024, ' ')))).toEqual(COC_DEVTUNNEL_PROFILE);
        expect(() => loadDevTunnelProfile(temporaryFile(json.padEnd(64 * 1024 + 1, ' ')))).toThrow('up to 64 KiB');
    });

    it('rejects missing, non-file, malformed, invalid UTF-8 and non-JSON input with one safe bounded error', () => {
        const privateMarker = 'private-input-marker';
        const fileName = temporaryFile(JSON.stringify({ token: privateMarker }), `${privateMarker}.json`);
        const files = [fileName, `${fileName}.missing`, path.dirname(fileName),
            temporaryFile(`{invalid: "${privateMarker}"}`), temporaryFile(`id: ${privateMarker}`),
            temporaryFile(`module.exports = ${JSON.stringify(fixture())}`, 'profile.js'),
            temporaryFile(Buffer.concat([Buffer.from(JSON.stringify(fixture())), Buffer.from([0xff])])),
            '', '   ', `bad\u0000${privateMarker}`];
        for (const invalidFile of files) {
            let error: unknown;
            try { loadDevTunnelProfile(invalidFile); } catch (caught) { error = caught; }
            expect(error).toBeInstanceOf(Error);
            expect((error as Error).message).toBe('Unable to load Dev Tunnel profile; expected valid UTF-8 JSON up to 64 KiB.');
            expect(String(error)).not.toContain(privateMarker);
            expect((error as Error).cause).toBeUndefined();
        }
    });

    it('selects explicit object, explicit file, environment file, then the built-in profile', () => {
        const raw = fixture(); raw.id = 'explicit';
        const fromFile = fixture(); fromFile.id = 'file';
        const profileFile = temporaryFile(JSON.stringify(fromFile));
        const fromEnv = fixture(); fromEnv.id = 'environment';
        const env = { SHORTCUTS_PROFILE: temporaryFile(JSON.stringify(fromEnv)) };
        expect(selectDevTunnelProfile({ profile: parseDevTunnelProfile(raw), env }).id).toBe('explicit');
        expect(selectDevTunnelProfile({ profileFile, env }).id).toBe('file');
        expect(selectDevTunnelProfile({ env }).id).toBe('environment');
        expect(selectDevTunnelProfile({ env: {} })).toBe(COC_DEVTUNNEL_PROFILE);
        expect(selectDevTunnelProfile({ env: { SHORTCUTS_PROFILE: '' } })).toBe(COC_DEVTUNNEL_PROFILE);
        expect(() => selectDevTunnelProfile({ env: { SHORTCUTS_PROFILE: '   ' } })).toThrow();
        vi.stubEnv('SHORTCUTS_PROFILE', env.SHORTCUTS_PROFILE);
        expect(selectDevTunnelProfile().id).toBe('environment');
    });

    it('rejects ambiguous or invalid explicit selections rather than falling back', () => {
        const profile = parseDevTunnelProfile(fixture());
        expect(() => selectDevTunnelProfile({ profile, profileFile: '' })).toThrow('not both');
        expect(() => selectDevTunnelProfile({ profile: { ...profile, version: 2 } as never, env: {} })).toThrow();
        expect(() => selectDevTunnelProfile({ profileFile: '', env: {} })).toThrow();
        expect(selectDevTunnelProfile({ profile, env: { SHORTCUTS_PROFILE: 'missing-profile.json' } })).toEqual(profile);
    });

    it('configures JSON module emission and keeps built-in JSON usable when copied', async () => {
        const ts = await import('typescript');
        const directory = fileURLToPath(new URL('../..', import.meta.url));
        const configFile = ts.readConfigFile(path.join(directory, 'tsconfig.json'), ts.sys.readFile);
        const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, directory);
        expect(config.options.resolveJsonModule).toBe(true);
        const emitted = new Map<string, string>();
        const program = ts.createProgram([path.join(directory, 'src/devtunnel/profiles/coc.ts')], config.options);
        program.emit(undefined, (fileName, text) => { if (fileName.endsWith('/profiles/coc.json') || fileName.endsWith('\\profiles\\coc.json')) { emitted.set('json', text); } });
        expect(JSON.parse(emitted.get('json')!)).toEqual(builtInJson);
        expect(loadDevTunnelProfile(temporaryFile(emitted.get('json')!))).toEqual(COC_DEVTUNNEL_PROFILE);
        expect(JSON.parse(readFileSync(path.join(directory, 'src/devtunnel/profiles/coc.json'), 'utf8'))).toEqual(builtInJson);
    });
});
