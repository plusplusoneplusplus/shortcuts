/**
 * N-API boundary tests for the language-server host's bookkeeping.
 *
 * `rust/core/tests/language_server_sessions.rs` pins the Rust core against
 * the TypeScript it replaced. This replays the same golden through the
 * wrapper, so the crossing is checked as callers see it: JSON values in and
 * out with their key order, `undefined` arguments, `null` answers, and the
 * lifecycle's states parsed back into objects. coc's
 * `sessions-golden.test.ts` replays the whole-session and manager scenarios.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
    LanguageServerClientRequests,
    LanguageServerSessionLifecycle,
    LanguageServerSessionRegistry,
    defaultClientCapabilities,
    loadNativeLanguageServerSessions,
    primeDocumentDefaults,
    resolveConfigurationSection,
    resolveFileIdentity,
    resolvePrimeDocument,
} from '../src/language-server-sessions';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(
        path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'language_server_sessions', 'golden.json'),
        'utf8',
    ),
);

const parse = (text: string | null): any => (text === null ? undefined : JSON.parse(text));

function lifecycle(options: any = {}): LanguageServerSessionLifecycle {
    return new LanguageServerSessionLifecycle({
        definitionId: 'demo',
        displayName: 'Demo',
        runtimeLabel: options.runtimeLabel,
        rootPath: '/work/project',
        command: options.command ?? '/opt/tools/bin/demo-ls',
        commandLabel: options.commandLabel,
        unavailableDetail: options.unavailableDetail,
        recoveryCommand: options.recoveryCommand,
        maxRestarts: options.maxRestarts,
        restartBackoffMs: options.restartBackoffMs,
    });
}

describe('client requests', () => {
    it('answers workspace/configuration as recorded', () => {
        for (const item of golden.configuration) {
            const settings = parse(item.settings);
            if (item.params !== undefined) {
                const handler = new LanguageServerClientRequests({ settings, workspaceFolders: () => [] })
                    .handlers().get('workspace/configuration')!;
                expect(JSON.stringify(handler(parse(item.params)))).toBe(item.result);
            } else {
                expect(JSON.stringify([resolveConfigurationSection(settings, parse(item.section))])).toBe(item.result);
            }
        }
    });

    it('keeps registrations as recorded', () => {
        for (const steps of golden.registrations) {
            let emitted: string | null = null;
            const requests = new LanguageServerClientRequests({
                workspaceFolders: () => [],
                onRegistrationsChanged: (registrations) => { emitted = JSON.stringify(registrations); },
            });
            const handlers = requests.handlers();
            for (const step of steps) {
                emitted = null;
                if (step.op === 'reset') requests.reset();
                else handlers.get(step.op === 'register' ? 'client/registerCapability' : 'client/unregisterCapability')!(parse(step.params));
                expect(emitted).toBe(step.emitted);
                expect(JSON.stringify(requests.getRegistrations())).toBe(step.registrations);
                expect(['workspace/didChangeWatchedFiles', 'textDocument/semanticTokens', 'replaced', 'm', 'n']
                    .filter((method) => requests.hasRegistration(method))).toEqual(step.has);
            }
        }
    });

    it('advertises the recorded default capabilities', () => {
        expect(JSON.stringify(defaultClientCapabilities())).toBe(golden.capabilities);
    });
});

describe('session lifecycle', () => {
    it('describes spawn failures as recorded', () => {
        for (const item of golden.failures.filter((f: any) => f.kind === 'spawn')) {
            const state = lifecycle(item.options).spawnFailed(item.code ?? undefined, item.message, '');
            expect(JSON.stringify(state)).toBe(item.state);
        }
    });

    it('decides first exits as recorded', () => {
        for (const item of golden.exits.filter((e: any) => e.restarts === 0 && !e.reachedReady)) {
            const session = lifecycle(item.options);
            for (let i = 0; i < item.references; i++) session.attach();
            const outcome = session.processExited(item.how, item.options.stderr ?? '');
            expect(outcome.action === 'restart' ? outcome.delayMs : null).toBe(item.delay);
            expect(JSON.stringify(outcome.state)).toBe(item.state);
        }
    });

    it('tracks progress from an idle session as recorded', () => {
        for (const item of golden.progress.filter((p: any) => p.status === 'starting')) {
            const session = lifecycle();
            session.beginLaunch('T');
            for (const step of item.steps) {
                const { suspend, state } = session.progress(parse(step.params), item.live, item.current);
                expect(suspend ?? null).toBe(step.suspend);
                expect(state?.status ?? null).toBe(step.status);
            }
        }
    });

    it('closes the priming document before the editor opens its own', () => {
        const session = lifecycle();
        expect(session.wantsPrime('workspace/symbol')).toBe(true);
        expect(session.wantsPrime('textDocument/hover')).toBe(false);
        session.primed('file:///p/a.txt');
        expect(session.wantsPrime('workspace/symbol')).toBe(false);
        expect(session.noteNotification('textDocument/didOpen', 'file:///p/b.txt')).toBe('file:///p/a.txt');
        expect(session.noteNotification('textDocument/didClose', 'file:///p/b.txt')).toBeUndefined();
        expect(session.wantsPrime('workspace/symbol')).toBe(true);
    });
});

describe('session registry', () => {
    const definition = { id: 'echo', displayName: 'Echo', command: 'echo-ls', args: [], languageIds: ['plaintext'], filePatterns: ['**/*.txt'] };
    const input = (editingSessionId: string) => ({
        workspaceId: 'w1',
        workspaceRoot: path.resolve('/w'),
        editingSessionId,
        relativePath: 'a.txt',
        rootPath: path.resolve('/w'),
        definition,
        searchPaths: [],
        maxSessionsPerWorkspace: 1,
        maxSessions: 24,
    });

    it('evicts an unreferenced session and refuses when every one is in use', () => {
        const registry = new LanguageServerSessionRegistry();
        const first = registry.acquire(input('b1'));
        expect(first).toMatchObject({ ok: true, created: true, closed: [] });
        expect(registry.acquire(input('b2'))).toEqual({
            closed: [],
            ok: false,
            detail: 'This repo is already running 1 language servers.',
        });
        registry.release((first as { handle: number }).handle);
        const second = registry.acquire(input('b2'));
        expect(second.closed.map((c) => [c.reason, c.editingSessionIds])).toEqual([['evicted', ['b1']]]);
        expect(registry.list('w1')).toEqual([expect.objectContaining({ projectRoot: '.', workspaceId: 'w1' })]);
        expect(registry.size).toBe(1);
    });
});

describe('priming and identity', () => {
    it('primes as recorded', () => {
        expect(primeDocumentDefaults()).toEqual({ maxDepth: 6, maxEntries: 20_000, maxBytes: 512 * 1024 });
        for (const item of golden.prime) {
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspsess-prime-')));
            try {
                fs.writeFileSync(path.join(root, 'CaseProbe'), '');
                const insensitive = fs.existsSync(path.join(root, 'caseprobe'));
                if (item.caseSensitiveOnly && insensitive) continue;
                const project = path.join(root, 'project');
                fs.mkdirSync(project);
                for (const [relative, content] of Object.entries<any>(item.files)) {
                    const target = path.join(project, ...relative.split('/'));
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    fs.writeFileSync(target, typeof content === 'string' ? content : Buffer.from(content.bytes));
                }
                const document = resolvePrimeDocument(item.definition, project, item.limits);
                const base = pathToFileURL(project).href;
                expect(document === undefined ? null : {
                    relativeUri: document.uri.slice(base.length),
                    languageId: document.languageId,
                    text: document.text,
                }).toEqual(item.document);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('resolves file identity on disk as recorded', () => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspsess-identity-')));
        const workspace = path.join(root, 'workspace');
        fs.mkdirSync(path.join(workspace, 'folder', 'deep'), { recursive: true });
        fs.writeFileSync(path.join(workspace, 'Mixed #%.ts'), 'one');
        fs.writeFileSync(path.join(workspace, 'folder', 'deep', 'file.txt'), 'x');
        fs.writeFileSync(path.join(root, 'outside.txt'), 'x');
        const ours = /^(Invalid workspace file path\.|File identity is ambiguous\. Retry opening the file\.|File identity escapes the workspace\.|File identity requires a regular file\.)$/;
        try {
            for (const item of golden.identity.disk) {
                let actual: any;
                try {
                    actual = { relative: item.relative, ok: resolveFileIdentity(workspace, item.relative) };
                } catch (error) {
                    const message = (error as Error).message;
                    actual = { relative: item.relative, error: ours.test(message) ? message : 'fs' };
                }
                expect(actual).toEqual(item);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps one-click install only for presets that run their own command', () => {
        for (const item of golden.installable) {
            expect(loadNativeLanguageServerSessions().filterInstallableLanguageServers(item.ids, item.effective)).toEqual(item.installable);
        }
    });
});
