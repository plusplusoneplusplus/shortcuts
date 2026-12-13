/**
 * The SDK addon (`coc-native-sdks`): the auth-sdk and messaging-sdk bindings,
 * linked into one binary and handed to the SDK wrappers by `src/sdks.ts`.
 *
 * The bindings' behaviour is tested in the SDK repos. What is proved here is
 * the linking and the wiring: every capability the wrappers check for is in the
 * binary CoC built, and a missing binary fails the way the main addon does.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    loadNativeAuth,
    loadNativeClaudeAuth,
    loadNativeGitHubAuth,
    loadNativeMessaging,
    loadNativeMicrosoftOAuthRefresh,
    loadNativeTeams,
    NativeAddonLoadError,
    nativeSdksAddonStatus,
    resetNativeAddonCache,
    sdksBinaryCandidates,
    sdksBinaryName,
} from '../src/index';
import { NativeAddonLoadError as AuthSdkLoadError } from '../sdks/auth-sdk/node/src/loader';

const built = sdksBinaryCandidates().some(candidate => fs.existsSync(candidate));

afterEach(() => {
    delete process.env.COC_NATIVE_SDKS_PATH;
    resetNativeAddonCache();
});

describe('SDK addon', () => {
    it('is named apart from the main addon and looked for beside it, then in prebuilt/', () => {
        expect(sdksBinaryName('linux', 'x64')).toBe('coc-native-sdks.linux-x64-gnu.node');
        expect(sdksBinaryName('win32', 'arm64')).toBe('coc-native-sdks.win32-arm64-msvc.node');
        const [local, prebuilt] = sdksBinaryCandidates('/pkg', 'darwin', 'arm64');
        expect(local).toBe(path.join('/pkg', 'coc-native-sdks.darwin-arm64.node'));
        expect(prebuilt).toBe(path.join('/pkg', 'prebuilt', 'darwin-arm64', 'coc-native-sdks.darwin-arm64.node'));
    });

    it.runIf(built)('carries every capability the auth and messaging wrappers check for', () => {
        expect(nativeSdksAddonStatus()).toMatchObject({ loaded: true });
        for (const load of [
            loadNativeAuth, loadNativeClaudeAuth, loadNativeGitHubAuth, loadNativeMicrosoftOAuthRefresh,
            loadNativeTeams, loadNativeMessaging,
        ]) {
            expect(load, load.name).not.toThrow();
        }
    });

    it('reports a missing binary as a NativeAddonLoadError callers can catch with coc-native\'s class', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-sdks-'));
        try {
            process.env.COC_NATIVE_SDKS_PATH = path.join(dir, 'missing.node');
            resetNativeAddonCache();
            expect(nativeSdksAddonStatus()).toMatchObject({ loaded: false });
            let caught: unknown;
            try {
                loadNativeAuth();
            } catch (error) {
                caught = error;
            }
            // The wrapper wraps the host's failure in its own class of the same name.
            expect(caught).toBeInstanceOf(AuthSdkLoadError);
            expect(caught).toBeInstanceOf(NativeAddonLoadError);
            expect(String((caught as Error).message)).toContain('coc-native-sdks');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('release staging', () => {
    it('stages the SDK addon into prebuilt/<triple>/ beside the main addon', async () => {
        // @ts-expect-error — a .mjs build script with no type declarations.
        const { isStageableBinary, tripleFromBinaryName } = await import('../../../scripts/stage-native-binaries.mjs');
        expect(isStageableBinary('coc-native-sdks.darwin-arm64.node')).toBe(true);
        expect(tripleFromBinaryName('coc-native-sdks.darwin-arm64.node')).toBe('darwin-arm64');
        expect(tripleFromBinaryName('coc-native-sdks.linux-x64-gnu.node')).toBe('linux-x64-gnu');
        expect(tripleFromBinaryName('coc-native.linux-x64-gnu.node')).toBe('linux-x64-gnu');
    });
});

describe('package root', () => {
    it('is found from src/ (tests) and from dist/src/ (compiled) alike', async () => {
        const { packageRootFrom } = await import('../src/package-root');
        const root = path.join(path.sep, 'app', 'node_modules', 'coc-native');
        expect(packageRootFrom(path.join(root, 'src'))).toBe(root);
        expect(packageRootFrom(path.join(root, 'dist', 'src'))).toBe(root);
        const asar = path.join(path.sep, 'App', 'app.asar', 'node_modules', 'coc-native');
        expect(packageRootFrom(path.join(asar, 'dist', 'src'))).toBe(asar);
    });
});
