/**
 * LanguageServersPanel — settings behavior for AC-01.
 *
 * Covers automatic availability, the effective definition list, custom definition
 * editing, and the field-level rejection path that must preserve the last
 * valid configuration. The panel is exercised through the DOM, not by reading
 * its source.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { LanguageServerDefinition } from '@plusplusoneplusplus/coc-shared/coc';

const get = vi.fn();
const update = vi.fn();
const retry = vi.fn();
const install = vi.fn();
const parseLanguageServerRejection = vi.fn();

vi.mock('../../../src/react/features/language-servers/languageServersApi', () => ({
    languageServersApi: {
        get: (...args: unknown[]) => get(...args),
        update: (...args: unknown[]) => update(...args),
        retry: (...args: unknown[]) => retry(...args),
        install: (...args: unknown[]) => install(...args),
        replace: vi.fn(),
    },
    parseLanguageServerRejection: (...args: unknown[]) => parseLanguageServerRejection(...args),
}));

const { LanguageServersPanel } = await import(
    '../../../src/react/features/language-servers/LanguageServersPanel'
);

const WS = 'ws-lsp-settings';

function def(overrides: Partial<LanguageServerDefinition> = {}): LanguageServerDefinition {
    return {
        id: 'typescript',
        displayName: 'TypeScript',
        languageIds: ['typescript'],
        filePatterns: ['**/*.ts'],
        command: 'typescript-language-server',
        args: ['--stdio'],
        rootMarkers: ['tsconfig.json'],
        builtIn: true,
        ...overrides,
    };
}

function response(overrides: Record<string, unknown> = {}) {
    return {
        definitions: [],
        effective: [def()],
        startable: [],
        status: 'missing' as const,
        warnings: [],
        runtimes: [],
        ...overrides,
    };
}

async function renderPanel(initial = response()) {
    get.mockResolvedValue(initial);
    render(<LanguageServersPanel workspaceId={WS} />);
    await screen.findByTestId('language-servers-section');
}

function typeDraft(fields: Record<string, string>) {
    for (const [field, value] of Object.entries(fields)) {
        fireEvent.change(screen.getByTestId(`server-field-${field}`), { target: { value } });
    }
}

describe('LanguageServersPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        parseLanguageServerRejection.mockReturnValue(null);
        retry.mockReset();
    });

    it('loads the owning workspace configuration', async () => {
        await renderPanel();
        expect(get).toHaveBeenCalledWith(WS);
        expect(screen.getByText('TypeScript')).toBeDefined();
        expect(screen.getByTestId('built-in-badge')).toBeDefined();
        expect(screen.getByTestId('language-server-runtime-status').textContent).toBe('Not started');
    });

    it('shows the Python preset beside the existing built-ins', async () => {
        await renderPanel(response({
            effective: [
                def(),
                def({
                    id: 'python',
                    displayName: 'Python',
                    languageIds: ['python'],
                    filePatterns: ['**/*.{py,pyi,pyw}'],
                    command: 'pyright-langserver',
                    rootMarkers: ['pyproject.toml'],
                }),
            ],
        }));

        expect(screen.getByText('TypeScript')).toBeDefined();
        expect(screen.getByText('Python')).toBeDefined();
        expect(screen.getAllByTestId('built-in-badge')).toHaveLength(2);
    });

    it('shows a loading placeholder before the config arrives', () => {
        get.mockReturnValue(new Promise(() => {}));
        render(<LanguageServersPanel workspaceId={WS} />);
        expect(screen.getByTestId('language-servers-loading')).toBeDefined();
    });

    it('reports a load failure instead of rendering an empty form', async () => {
        get.mockRejectedValue(new Error('host offline'));
        render(<LanguageServersPanel workspaceId={WS} />);
        expect((await screen.findByTestId('language-servers-error')).textContent).toBe('host offline');
    });

    it('ignores stale enable flags: no master switch, every server on unless this workspace turned it off', async () => {
        await renderPanel(response({ enabled: false, effective: [{ ...def(), enabled: false }, def({ id: 'python', displayName: 'Python' })] }));
        expect(screen.queryByTestId('language-support-toggle')).toBeNull();
        expect(screen.queryByTestId('language-server-enabled')).toBeNull();
        const toggles = screen.getAllByTestId('language-server-toggle') as HTMLInputElement[];
        expect(toggles.map(toggle => toggle.checked)).toEqual([true, true]);
        expect(screen.getAllByTestId('edit-server-btn')).toHaveLength(2);
        expect(screen.getAllByTestId('language-server-runtime-status')).toHaveLength(2);
        expect(update).not.toHaveBeenCalled();
    });

    it('shows a server this workspace turned off as Off', async () => {
        await renderPanel(response({ effective: [def(), def({ id: 'go', displayName: 'Go' })], disabled: ['go'] }));
        const toggles = screen.getAllByTestId('language-server-toggle') as HTMLInputElement[];
        expect(toggles.map(toggle => toggle.checked)).toEqual([true, false]);
        expect(screen.getAllByTestId('language-server-runtime-status')[1].textContent).toBe('Off');
    });

    it('turns a server off and back on for this workspace', async () => {
        const effective = [def(), def({ id: 'go', displayName: 'Go' })];
        await renderPanel(response({ effective }));
        update.mockResolvedValueOnce(response({ effective, disabled: ['go'] }));
        fireEvent.click(screen.getAllByTestId('language-server-toggle')[1]);
        await waitFor(() => expect(update).toHaveBeenCalledWith(WS, { disabled: ['go'] }));
        await waitFor(() => expect((screen.getAllByTestId('language-server-toggle')[1] as HTMLInputElement).checked).toBe(false));

        update.mockResolvedValueOnce(response({ effective, disabled: [] }));
        fireEvent.click(screen.getAllByTestId('language-server-toggle')[1]);
        await waitFor(() => expect(update).toHaveBeenLastCalledWith(WS, { disabled: [] }));
        await waitFor(() => expect((screen.getAllByTestId('language-server-toggle')[1] as HTMLInputElement).checked).toBe(true));
    });

    it('renders an empty state when no definitions are effective', async () => {
        await renderPanel(response({ effective: [] }));
        expect(screen.getByTestId('no-language-servers')).toBeDefined();
    });

    it('surfaces config warnings from the server', async () => {
        await renderPanel(response({ warnings: [{ kind: 'invalid-entry', message: 'Dropped one invalid definition' }] }));
        expect(screen.getByTestId('language-servers-warning').textContent).toBe('Dropped one invalid definition');
    });

    it('aggregates mixed root states without claiming the whole server is healthy', async () => {
        await renderPanel(response({
            effective: [def({ id: 'rust', displayName: 'Rust' })],
            runtimes: [
                {
                    sessionId: 'ready',
                    workspaceId: WS,
                    definitionId: 'rust',
                    displayName: 'Rust',
                    projectRoot: 'crates/one',
                    status: 'ready',
                },
                {
                    sessionId: 'missing',
                    workspaceId: WS,
                    definitionId: 'rust',
                    displayName: 'Rust',
                    projectRoot: 'crates/two',
                    status: 'unavailable',
                    detail: 'rust-analyzer is not installed',
                    recoveryCommand: 'rustup component add rust-analyzer',
                    lastAttemptAt: '2026-09-12T05:00:00.000Z',
                },
            ],
        }));

        expect(screen.getByTestId('language-server-runtime-status').textContent)
            .toBe('Ready in 1 root · Needs setup in 1 root');
        fireEvent.click(screen.getByTestId('language-server-runtime-status'));
        expect(screen.getByTestId('language-server-runtime-details').textContent).toContain('crates/two');
    });

    it.each([
        ['Linux', 'apt install clangd'],
        ['macOS', 'brew install llvm'],
        ['Windows', 'winget install LLVM.LLVM'],
    ])('renders the %s clangd install hint without a host path', async (_platform, installCommand) => {
        const clangd = def({
            id: 'clangd',
            displayName: 'C / C++ (clangd)',
            languageIds: ['c', 'cpp'],
            filePatterns: ['**/*.{c,cpp,h,hpp}'],
            command: 'clangd',
            args: ['--background-index=false'],
            rootMarkers: ['compile_commands.json', '.clangd', 'compile_flags.txt'],
        });
        await renderPanel(response({
            effective: [clangd],
            runtimes: [{
                sessionId: `missing-${_platform}`,
                workspaceId: WS,
                definitionId: 'clangd',
                displayName: 'C / C++ (clangd)',
                projectRoot: '.',
                status: 'unavailable',
                detail: `Executable not found: clangd. Install with: ${installCommand}`,
                runtime: 'Server: unavailable',
                recoveryCommand: installCommand,
            }],
        }));

        fireEvent.click(screen.getByTestId('language-server-runtime-status'));
        const details = screen.getByTestId('language-server-runtime-details').textContent ?? '';
        expect(details).toContain(`Executable not found: clangd. Install with: ${installCommand}`);
        expect(details).not.toContain('/opt/private/clangd');
        expect(details).not.toContain('C:\\private\\clangd.exe');
    });

    describe('one-click install', () => {
        const goDef = def({ id: 'go', displayName: 'Go', command: 'gopls', args: [] });
        const missing = {
            sessionId: 'go-root',
            workspaceId: WS,
            definitionId: 'go',
            displayName: 'Go',
            projectRoot: '.',
            status: 'unavailable' as const,
            detail: 'Executable not found: gopls',
            recoveryCommand: 'go install golang.org/x/tools/gopls@latest',
        };

        it('installs a missing server the host can install and shows it ready', async () => {
            await renderPanel(response({ effective: [goDef], runtimes: [missing], installable: ['go'] }));
            install.mockResolvedValue(response({ effective: [goDef], runtimes: [{ ...missing, status: 'ready' }], installable: ['go'] }));
            fireEvent.click(screen.getByTestId('language-server-runtime-status'));
            fireEvent.click(screen.getByTestId('language-server-install'));
            await waitFor(() => expect(install).toHaveBeenCalledWith(WS, 'go'));
            await waitFor(() => expect(screen.getByTestId('language-server-runtime-status').textContent).toBe('Ready in 1 root'));
        });

        it('shows why an install failed', async () => {
            await renderPanel(response({ effective: [goDef], runtimes: [missing], installable: ['go'] }));
            install.mockRejectedValue(new Error('Install exited with code 1'));
            fireEvent.click(screen.getByTestId('language-server-runtime-status'));
            fireEvent.click(screen.getByTestId('language-server-install'));
            expect((await screen.findByTestId('language-server-install-error')).textContent).toBe('Install exited with code 1');
        });

        it('offers no install when the host cannot install the server', async () => {
            await renderPanel(response({ effective: [goDef], runtimes: [missing], installable: [] }));
            fireEvent.click(screen.getByTestId('language-server-runtime-status'));
            expect(screen.queryByTestId('language-server-install')).toBeNull();
            expect(screen.getByTestId('language-server-copy-command')).toBeDefined();
        });
    });

    it('retries the failed root and replaces the runtime summary', async () => {
        const failed = {
            sessionId: 'failed-root',
            workspaceId: WS,
            definitionId: 'typescript',
            displayName: 'TypeScript',
            projectRoot: '.',
            status: 'failed' as const,
            detail: 'Initialization rejected',
        };
        await renderPanel(response({ effective: [def({ enabled: true })], runtimes: [failed] }));
        retry.mockResolvedValue(response({
            effective: [def({ enabled: true })],
            runtimes: [{ ...failed, status: 'ready', detail: undefined }],
        }));

        fireEvent.click(screen.getByTestId('language-server-runtime-status'));
        fireEvent.click(screen.getByTestId('language-server-retry'));

        await waitFor(() => expect(retry).toHaveBeenCalledWith(WS, 'failed-root'));
        await waitFor(() => expect(screen.getByTestId('language-server-runtime-status').textContent).toBe('Ready in 1 root'));
    });

    it('saves a custom definition with list fields split from comma text', async () => {
        await renderPanel();
        update.mockResolvedValue(response());
        fireEvent.click(screen.getByTestId('add-server-btn'));
        typeDraft({
            id: 'fixture',
            displayName: 'Fixture Server',
            command: 'node',
            args: 'fixture-server.js, --stdio',
            filePatterns: '**/*.fixture, **/*.fx',
            languageIds: 'fixture',
            rootMarkers: 'fixture.json',
        });
        fireEvent.click(screen.getByTestId('save-server-btn'));
        await waitFor(() => expect(update).toHaveBeenCalled());
        expect(update.mock.calls[0][1]).not.toHaveProperty('enabled');
        expect(update.mock.calls[0][1].definitions[0]).not.toHaveProperty('enabled');
        expect(update.mock.calls[0][1].definitions[0]).toMatchObject({
            id: 'fixture',
            displayName: 'Fixture Server',
            command: 'node',
            args: ['fixture-server.js', '--stdio'],
            filePatterns: ['**/*.fixture', '**/*.fx'],
            languageIds: ['fixture'],
            rootMarkers: ['fixture.json'],
        });
        await waitFor(() => expect(screen.queryByTestId('server-editor')).toBeNull());
    });

    it('edits a preset while preserving runtime, project, and process settings', async () => {
        const retained = {
            initializationOptions: { fallbackFlags: ['-std=c++20'] },
            settings: { language: { mode: 'strict' } },
            extensionLanguageIds: { '.ts': 'typescript' },
            sessionScope: 'workspace' as const,
            maxSessions: 3,
            requestTimeoutMs: 120_000,
            idleTimeoutMs: 60_000,
            priority: 80,
        };
        await renderPanel(response({ effective: [def(retained)] }));
        update.mockResolvedValue(response());
        fireEvent.click(screen.getByTestId('edit-server-btn'));
        expect((screen.getByTestId('server-field-command') as HTMLInputElement).value).toBe('typescript-language-server');
        expect((screen.getByTestId('server-field-id') as HTMLInputElement).disabled).toBe(true);
        typeDraft({ command: '/opt/ts/bin/server' });
        fireEvent.click(screen.getByTestId('save-server-btn'));
        await waitFor(() => expect(update).toHaveBeenCalled());
        expect(update.mock.calls[0][1]).not.toHaveProperty('enabled');
        expect(update.mock.calls[0][1].definitions[0]).not.toHaveProperty('enabled');
        expect(update.mock.calls[0][1].definitions[0]).toMatchObject({
            id: 'typescript',
            command: '/opt/ts/bin/server',
            builtIn: true,
            ...retained,
        });
    });

    it('replaces an existing override rather than appending a duplicate id', async () => {
        const stored = def({ id: 'fixture', displayName: 'Fixture', builtIn: false });
        await renderPanel(response({ definitions: [stored], effective: [stored] }));
        update.mockResolvedValue(response());
        fireEvent.click(screen.getByTestId('edit-server-btn'));
        typeDraft({ displayName: 'Fixture Two' });
        fireEvent.click(screen.getByTestId('save-server-btn'));
        await waitFor(() => expect(update).toHaveBeenCalled());
        const sent = update.mock.calls[0][1].definitions;
        expect(sent).toHaveLength(1);
        expect(sent[0].displayName).toBe('Fixture Two');
    });

    it('removes a stored custom definition but offers no delete for a preset', async () => {
        const stored = def({ id: 'fixture', displayName: 'Fixture', builtIn: false });
        await renderPanel(response({ definitions: [stored], effective: [def(), stored] }));
        expect(screen.getAllByTestId('remove-server-btn')).toHaveLength(1);
        update.mockResolvedValue(response());
        fireEvent.click(screen.getByTestId('remove-server-btn'));
        await waitFor(() => expect(update).toHaveBeenCalledWith(WS, { definitions: [] }));
    });

    it('anchors a rejection on the offending input and keeps the editor open', async () => {
        await renderPanel();
        parseLanguageServerRejection.mockReturnValue({
            errors: [{ field: 'definitions.0.command', message: 'Command must not contain shell metacharacters' }],
            config: { definitions: [] },
        });
        update.mockRejectedValue(new Error('Bad Request'));
        fireEvent.click(screen.getByTestId('add-server-btn'));
        typeDraft({ id: 'fixture', command: 'node && rm -rf /' });
        fireEvent.click(screen.getByTestId('save-server-btn'));
        const message = await screen.findByTestId('server-field-error-command');
        expect(message.textContent).toBe('Command must not contain shell metacharacters');
        expect(screen.getByTestId('server-editor')).toBeDefined();
        expect((screen.getByTestId('server-field-command') as HTMLInputElement).value).toBe('node && rm -rf /');
    });

    it('reports a non-validation failure as a plain error', async () => {
        await renderPanel();
        parseLanguageServerRejection.mockReturnValue(null);
        update.mockRejectedValue(new Error('network down'));
        fireEvent.click(screen.getByTestId('add-server-btn'));
        fireEvent.click(screen.getByTestId('save-server-btn'));
        expect((await screen.findByTestId('language-servers-error')).textContent).toBe('network down');
    });

    it('clears field errors when the editor is reopened', async () => {
        await renderPanel();
        parseLanguageServerRejection.mockReturnValue({
            errors: [{ field: 'definitions.0.id', message: 'id is required' }],
        });
        update.mockRejectedValue(new Error('Bad Request'));
        fireEvent.click(screen.getByTestId('add-server-btn'));
        fireEvent.click(screen.getByTestId('save-server-btn'));
        await screen.findByTestId('server-field-error-id');
        fireEvent.click(screen.getByTestId('cancel-server-btn'));
        fireEvent.click(screen.getByTestId('add-server-btn'));
        expect(screen.queryByTestId('server-field-error-id')).toBeNull();
    });
});

describe('LanguageServersPanel executable search paths', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        parseLanguageServerRejection.mockReturnValue(null);
    });

    it('loads stored paths, saves edits through the owning workspace, and explains the restart', async () => {
        await renderPanel(response({ searchPaths: ['/opt/tools/bin'] }));
        expect((screen.getByLabelText('Search path 1') as HTMLInputElement).value).toBe('/opt/tools/bin');
        const save = screen.getByTestId('search-path-save') as HTMLButtonElement;
        expect(save.disabled).toBe(true);

        fireEvent.click(screen.getByTestId('search-path-add'));
        fireEvent.change(screen.getByLabelText('Search path 2'), { target: { value: ' ~/.cargo/bin ' } });
        fireEvent.click(screen.getByTestId('search-path-add'));
        update.mockResolvedValue(response({ searchPaths: ['/opt/tools/bin', '~/.cargo/bin'] }));
        expect(save.disabled).toBe(false);
        fireEvent.click(save);

        // The blank third row is dropped, not reported.
        await waitFor(() => expect(update).toHaveBeenCalledWith(WS, { searchPaths: ['/opt/tools/bin', '~/.cargo/bin'] }));
        expect((await screen.findByTestId('search-path-message')).textContent).toMatch(/restart with the new paths/);
        expect(screen.getByRole('status').textContent).toMatch(/Retry/);
        expect(screen.queryByLabelText('Search path 3')).toBeNull();
        expect((screen.getByTestId('search-path-save') as HTMLButtonElement).disabled).toBe(true);
    });

    it('anchors a rejected path on its row and keeps the edit for correction', async () => {
        await renderPanel(response({ searchPaths: [] }));
        fireEvent.click(screen.getByTestId('search-path-add'));
        fireEvent.click(screen.getByTestId('search-path-add'));
        fireEvent.change(screen.getByLabelText('Search path 2'), { target: { value: 'relative/bin' } });
        const rejection = { errors: [{ field: 'searchPaths.0', message: 'Search path must be an absolute folder or start with ~' }] };
        update.mockRejectedValue(new Error('400'));
        parseLanguageServerRejection.mockReturnValue(rejection);
        fireEvent.click(screen.getByTestId('search-path-save'));

        // Submitted index 0 came from row 2, because row 1 was blank.
        expect((await screen.findByTestId('search-path-error-1')).textContent).toMatch(/absolute/);
        const input = screen.getByLabelText('Search path 2');
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect((input as HTMLInputElement).value).toBe('relative/bin');
        expect(screen.getByTestId('search-path-message').textContent).toMatch(/previous paths are still in use/);
    });

    it('removes a path and points unavailable servers at the setting', async () => {
        await renderPanel(response({
            searchPaths: ['/a', '/b'],
            runtimes: [{
                sessionId: 's1', workspaceId: WS, definitionId: 'typescript', displayName: 'TypeScript',
                projectRoot: '.', status: 'unavailable', detail: 'Executable not found: rust-analyzer',
            }],
        }));
        fireEvent.click(screen.getByRole('button', { name: 'Remove search path 1' }));
        expect((screen.getByLabelText('Search path 1') as HTMLInputElement).value).toBe('/b');

        fireEvent.click(screen.getByTestId('language-server-runtime-status'));
        expect(screen.getByTestId('language-server-search-path-hint').textContent).toMatch(/Executable search paths/);
    });
});
