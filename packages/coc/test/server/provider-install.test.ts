/**
 * Optional provider SDK installs (ExtensionService.InstallExtension, providers) and their
 * status. No real npm installs run: the test packages are already installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { Code } from '@connectrpc/connect';
import {
    installProviderSdk,
    clearInstallStates,
    getInstallState,
    getResolvedInstallState,
} from '../../src/server/providers/provider-install';

describe('Provider SDK installs', () => {
    let dataDir: string;

    beforeEach(() => {
        clearInstallStates();
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-install-test-'));
    });

    afterEach(() => {
        clearInstallStates();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    describe('getResolvedInstallState', () => {
        it('reports the import-only Codex SDK package as installed', () => {
            expect(getResolvedInstallState('codex').status).toBe('installed');
        });

        it('reports the Claude Agent SDK package as installed', () => {
            expect(getResolvedInstallState('claude').status).toBe('installed');
        });

        it('reports not-installed for a provider with no package', () => {
            expect(getResolvedInstallState('unknown').status).toBe('not-installed');
            expect(getInstallState('never-set-provider').status).toBe('not-installed');
        });
    });

    describe('installProviderSdk', () => {
        it('rejects an unknown provider as InvalidArgument', () => {
            expect(() => installProviderSdk('unknown', dataDir)).toThrow(expect.objectContaining({ code: Code.InvalidArgument }));
        });

        it('answers installed (and re-registers) when the package is already there', () => {
            expect(installProviderSdk('codex', dataDir)).toMatchObject({ status: 'installed' });
            expect(installProviderSdk('claude', dataDir)).toMatchObject({ status: 'installed' });
            expect(getInstallState('claude').status).toBe('installed');
        });

        it('fails as Internal when the install directory is missing', () => {
            const badDir = path.join(os.tmpdir(), 'no-such-dir-' + Date.now());
            expect(() => installProviderSdk('codex', badDir)).toThrow(expect.objectContaining({ code: Code.Internal }));
        });

        it('fails as Internal when the install directory is a file', () => {
            const file = path.join(dataDir, 'not-a-dir');
            fs.writeFileSync(file, '');
            expect(() => installProviderSdk('codex', file)).toThrow(expect.objectContaining({ code: Code.Internal }));
        });
    });
});
