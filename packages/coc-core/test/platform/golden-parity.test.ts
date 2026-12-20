/**
 * The platform helpers behave as they did before they moved to Rust.
 *
 * `golden.json` was generated from the TypeScript implementation (see
 * `coc-native/rust/base/tests/fixtures/workspace/generate-golden.cjs`); the
 * Rust crate replays the same file in `workspace_golden.rs`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import * as platform from '@plusplusoneplusplus/coc-native';

const golden = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, '../../../coc-native/rust/base/tests/fixtures/workspace/golden.json'), 'utf8'));
const realPlatform = process.platform;

type Case = { input: any; expect?: unknown; error?: string };

function replay(cases: Case[], call: (input: any) => unknown): void {
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
        if (realPlatform === 'win32' && c.input?.hostPaths) {
            continue;
        }
        const win32 = c.input?.win32;
        // Rust's pure Host golden tests cover both platforms; N-API uses the real host.
        if (typeof win32 === 'boolean' && win32 !== (realPlatform === 'win32')) continue;
        platform.clearWorkspaceExecutionCaches();
        try {
            if (c.error !== undefined) {
                expect(() => call(c.input), JSON.stringify(c.input)).toThrow(c.error);
            } else {
                expect(JSON.parse(JSON.stringify(call(c.input) ?? null)), JSON.stringify(c.input)).toEqual(c.expect);
            }
        } finally {
            Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
            platform.clearWorkspaceExecutionCaches();
        }
    }
}

const ctxOf = (p: string) => platform.resolveWorkspaceExecutionContext(p);

describe('platform golden parity', () => {
    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    });

    it('path-utils', () => {
        for (const [name, cases] of Object.entries<Case[]>(golden.pathUtils)) {
            if (name === 'toWslUncPath') {
                replay(cases, (a) => platform.toWslUncPath(a[0], a[1]));
            } else {
                replay(cases, (p) => (platform as any)[name](p));
            }
        }
    });

    it('resolveWorkspaceExecutionContext', () => {
        replay(golden.resolveContext, (i) => platform.resolveWorkspaceExecutionContext(i.path ?? undefined));
    });

    it('translatePathForExecution', () => {
        replay(golden.translateForExecution, (i) => platform.translatePathForExecution(i.target, ctxOf(i.ctx)));
    });

    it('translatePathForHostFilesystem', () => {
        replay(golden.hostFilesystem, (i) =>
            platform.translatePathForHostFilesystem(i.target, i.ctx ? ctxOf(i.ctx) : undefined));
    });

    it('path resolution and normalization', () => {
        replay(golden.resolveIn, (i) => platform.resolvePathInExecutionContext(i.base, [...i.segments]));
        replay(golden.resolveHostFilesystem, (i) => platform.resolvePathForHostFilesystem(i.base, [...i.segments]));
        replay(golden.normalizeExecutionPath, (i) => platform.normalizeExecutionPath(i.path));
        replay(golden.isWslPath, (i) => platform.isWslPath(i.path));
    });

    it('isWithinDirectory', () => {
        replay(golden.isWithinDirectory, (i) => platform.isWithinDirectory(i.target, i.base));
    });

    it('WSL command helpers', () => {
        replay(golden.buildWslCommandArgs, (i) => platform.buildWslCommandArgs(
            { kind: 'wsl', linuxWorkingDirectory: i.linux, distro: i.distro ?? undefined, originalWorkingDirectory: i.linux },
            i.argv));
        replay(golden.normalizeWslExecutionPath, (i) => platform.normalizeWslExecutionPath(i.linux, i.distro ?? undefined));
        const saved = process.env['SystemRoot'];
        try {
            replay(golden.wslExecutablePath, (root: string | null) => {
                if (root === null) { delete process.env['SystemRoot']; } else { process.env['SystemRoot'] = root; }
                return platform.getWslExecutablePath();
            });
        } finally {
            if (saved === undefined) { delete process.env['SystemRoot']; } else { process.env['SystemRoot'] = saved; }
        }
    });
});
