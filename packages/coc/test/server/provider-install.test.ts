/**
 * Optional provider SDK installs (ExtensionService.InstallExtension, providers) and their
 * status. No real npm installs run: the test packages are already installed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { createRequire } from 'module';
import { Code } from '@connectrpc/connect';
import {
    installProviderSdk,
    clearInstallStates,
    getInstallState,
    getResolvedInstallState,
    noteProviderInstall,
    providerInstallPlan,
    providerInstallSpec,
    providerToolVersion,
    CODEX_SDK_VERSION,
} from '../../src/server/providers/provider-install';
import { CLAUDE_AGENT_SDK_VERSION, claudeCodeBinaryPackages } from '../../src/agents';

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

        it('reports the Claude Code CLI package as installed', () => {
            expect(getResolvedInstallState('claude').status).toBe('installed');
        });

        it('reports not-installed for a provider with no package', () => {
            expect(getResolvedInstallState('unknown').status).toBe('not-installed');
            expect(getInstallState('never-set-provider').status).toBe('not-installed');
        });
    });

    describe('providerInstallSpec', () => {
        it('installs this machine\'s Claude Code CLI package at the pinned version, not the Agent SDK', () => {
            const spec = providerInstallSpec('claude');
            expect(spec).toBe(`${claudeCodeBinaryPackages()[0]}@${CLAUDE_AGENT_SDK_VERSION}`);
            expect(spec).toMatch(/^@anthropic-ai\/claude-agent-sdk-[a-z0-9]+-[a-z0-9]+(-musl)?@\d+\.\d+\.\d+$/);
        });

        it('installs the Codex SDK CoC ships with, and knows no other provider', () => {
            const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf-8'));
            expect(shipped.dependencies['@openai/codex-sdk']).toBe(CODEX_SDK_VERSION);
            expect(providerInstallSpec('codex')).toBe(`@openai/codex-sdk@${CODEX_SDK_VERSION}`);
            expect(providerInstallSpec('unknown')).toBeUndefined();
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

    describe('providerToolVersion', () => {
        it('reads the version of the package that runs', () => {
            const codex = JSON.parse(fs.readFileSync(createRequire(__filename).resolve('@openai/codex/package.json'), 'utf-8'));
            expect(providerToolVersion('codex')).toBe(codex.version);
            expect(providerToolVersion('claude')).toBe(CLAUDE_AGENT_SDK_VERSION);
        });

        it('has none for a tool CoC does not install', () => {
            expect(providerToolVersion('copilot')).toBe('');
            expect(providerToolVersion('freehand')).toBe('');
        });
    });

    describe('an install in coc-server', () => {
        it('gets what to install, where, and how it stands', () => {
            expect(providerInstallPlan('codex', dataDir)).toEqual({ spec: `@openai/codex-sdk@${CODEX_SDK_VERSION}`, folder: dataDir, status: 'installed' });
            expect(providerInstallPlan('unknown', dataDir)).toEqual({ known: ['codex', 'claude'] });
            expect(providerInstallPlan('codex', undefined)).toEqual({ available: false });
        });

        it('shows how it goes here too', () => {
            const failed = { status: 'error', error: 'npm install exited with code 1' } as const;
            noteProviderInstall('codex', failed);
            expect(getInstallState('codex')).toEqual(failed);
            noteProviderInstall('codex', { status: 'installed' });
            expect(getInstallState('codex')).toEqual({ status: 'installed' });
        });
    });
});
