/**
 * Building, staging and resolving `coc-server`, the Rust front of the CoC
 * server: the build names it like the resolver does, release staging parses
 * that name back into the `prebuilt/<triple>/` directory the resolver tries,
 * and the resolver finds it there, inside `app.asar.unpacked` when packaged.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { cocServerBinaryCandidates, cocServerBinaryName, findCocServerBinary } from '../src/coc-server';

// @ts-expect-error — .mjs build scripts with no type declarations.
import { CRATE, buildCocServer, buildCocServerAndSymbolsLsp, cocServerBinaryName as scriptBinaryName } from '../scripts/build-coc-server.mjs';
// @ts-expect-error — .mjs build scripts with no type declarations.
import { cargoArgs, cargoOutputPath } from '../scripts/build-symbols-lsp.mjs';
// @ts-expect-error — .mjs build scripts with no type declarations.
import { isStageableBinary, tripleFromBinaryName } from '../../../scripts/stage-native-binaries.mjs';

const RELEASED: Array<[string, string, string]> = [
    ['linux', 'x64', 'linux-x64-gnu'],
    ['linux', 'arm64', 'linux-arm64-gnu'],
    ['darwin', 'arm64', 'darwin-arm64'],
    ['win32', 'x64', 'win32-x64-msvc'],
];

let tmp: string | undefined;
afterEach(() => {
    if (tmp) {fs.rmSync(tmp, { recursive: true, force: true });}
    tmp = undefined;
});

describe('coc-server binary name', () => {
    it.each(RELEASED)('%s %s → the same name in the build, the resolver and staging', (platform, arch, triple) => {
        const name = cocServerBinaryName(platform, arch);
        expect(name).toBe(`coc-server.${triple}${platform === 'win32' ? '.exe' : ''}`);
        expect(scriptBinaryName(platform, arch)).toBe(name);
        expect(isStageableBinary(name)).toBe(true);
        expect(tripleFromBinaryName(name)).toBe(triple);
    });
});

describe('the build', () => {
    it('asks cargo for the coc-server crate and reads its own output path', () => {
        expect(CRATE).toBe('coc-server');
        const args = cargoArgs({ profile: 'release', target: 'aarch64-apple-darwin', crate: CRATE });
        expect(args).toEqual(expect.arrayContaining(['-p', 'coc-server', '--release', '--target', 'aarch64-apple-darwin']));
        expect(cargoOutputPath({ profile: 'release', target: 'aarch64-apple-darwin', platform: 'darwin', crate: CRATE }))
            .toMatch(/target[\\/]aarch64-apple-darwin[\\/]release[\\/]coc-server$/);
        expect(cargoOutputPath({ profile: 'debug', platform: 'win32', crate: CRATE })).toMatch(/coc-server\.exe$/);
    });

    it('fails loudly when cargo produced nothing at the expected path', () => {
        const calls: string[][] = [];
        expect(() => buildCocServer({
            profile: 'release', target: 'nonexistent-triple', run: (args: string[]) => calls.push(args), logger: { log: () => undefined },
        })).toThrow(/did not produce/);
        expect(calls[0]).toEqual(expect.arrayContaining(['-p', 'coc-server']));
    });

    it('builds the language server in the same cargo command and runs cargo once', () => {
        const calls: string[][] = [];
        expect(() => buildCocServerAndSymbolsLsp({
            profile: 'release', target: 'nonexistent-triple', run: (args: string[]) => calls.push(args), logger: { log: () => undefined },
        })).toThrow(/did not produce/);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual(expect.arrayContaining(['-p', 'coc-server', '-p', 'coc-symbols-lsp']));
    });
});

describe('findCocServerBinary', () => {
    it('finds a release binary staged under prebuilt/<triple>/', () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-server-resolve-'));
        const staged = path.join(tmp, 'prebuilt', 'linux-x64-gnu', 'coc-server.linux-x64-gnu');
        const candidates = cocServerBinaryCandidates(tmp, 'linux', 'x64');
        expect(candidates).toContain(staged);
        expect(findCocServerBinary({}, candidates)).toBeUndefined();
        fs.mkdirSync(path.dirname(staged), { recursive: true });
        fs.writeFileSync(staged, '');
        expect(findCocServerBinary({}, candidates)).toBe(staged);
    });

    it('prefers a local build next to the package', () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-server-resolve-'));
        const candidates = cocServerBinaryCandidates(tmp, 'win32', 'x64');
        expect(candidates[0]).toBe(path.join(tmp, 'coc-server.win32-x64-msvc.exe'));
        expect(candidates[1]).toBe(path.join(tmp, 'prebuilt', 'win32-x64-msvc', 'coc-server.win32-x64-msvc.exe'));
    });

    it('points into app.asar.unpacked inside a packaged app', () => {
        const root = path.join(path.sep, 'Applications', 'CoC.app', 'Contents', 'Resources', 'app.asar', 'node_modules', '@plusplusoneplusplus', 'coc-native');
        for (const candidate of cocServerBinaryCandidates(root, 'darwin', 'arm64')) {
            expect(candidate).toContain(`${path.sep}app.asar.unpacked${path.sep}`);
        }
    });

    it('uses COC_SERVER_BIN alone when set, and ignores a directory', () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-server-resolve-'));
        const override = path.join(tmp, 'my-coc-server');
        const other = path.join(tmp, 'other');
        fs.writeFileSync(other, '');
        expect(findCocServerBinary({ COC_SERVER_BIN: override }, [other])).toBeUndefined();
        fs.writeFileSync(override, '');
        expect(findCocServerBinary({ COC_SERVER_BIN: override }, [other])).toBe(override);
        expect(findCocServerBinary({ COC_SERVER_BIN: tmp }, [other])).toBeUndefined();
    });
});
