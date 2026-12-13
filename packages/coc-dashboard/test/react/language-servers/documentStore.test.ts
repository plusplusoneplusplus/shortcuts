/**
 * Authoritative document buffers on top of the language-server transport.
 *
 * The transport is faked (`FakeClient` in `fakeLanguageTransport.ts` implements
 * the slice the store uses), but the store itself is real: version
 * sequencing, `didOpen`/`didChange`/`didSave`/`didClose` ordering, reference
 * counting across views, diagnostics routing, and full-text replay after a
 * host session is replaced.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    LanguageDocumentStore,
    browserDocumentUri,
    getLanguageDocumentStore,
    readSyncOptions,
    resetLanguageDocumentStoresForTests,
    type LspDiagnostic,
} from '../../../src/react/features/language-servers/documentStore';
import {
    CONTAINER_UNSUPPORTED_REASON,
    LanguageServerClient,
    resetLanguageServerClientsForTests,
} from '../../../src/react/features/language-servers/languageServerClient';
import { toMarkers } from '../../../src/react/features/language-servers/monacoBridge';
import { FakeClient, FakeSocket, diagnostic, readyState } from './fakeLanguageTransport';

describe('readSyncOptions', () => {
    it('reads the shorthand number form', () => {
        expect(readSyncOptions(readyState({ textDocumentSync: 2 }))).toEqual({
            change: 2,
            includeTextOnSave: false,
            openClose: true,
        });
    });

    it('reads the options-object form including save text', () => {
        const state = readyState({ textDocumentSync: { openClose: true, change: 2, save: { includeText: true } } });
        expect(readSyncOptions(state)).toEqual({ change: 2, includeTextOnSave: true, openClose: true });
    });

    it('falls back to full sync when the server advertises nothing usable', () => {
        expect(readSyncOptions(readyState({}))).toEqual({ change: 1, includeTextOnSave: false, openClose: true });
        expect(readSyncOptions(undefined)).toEqual({ change: 1, includeTextOnSave: false, openClose: true });
    });
});

describe('language document store registry', () => {
    afterEach(() => {
        resetLanguageDocumentStoresForTests();
        resetLanguageServerClientsForTests();
    });

    it('isolates independent chats while retaining one document and attachment within a scope', () => {
        const a = getLanguageDocumentStore('ws', 'remote:server:ws', 'chat-a');
        const b = getLanguageDocumentStore('ws', 'remote:server:ws', 'chat-b');
        const one = a.open({ path: 'src/Mixed.ts', text: 'disk' });
        one.update('edit A');
        const mirror = a.open({ path: 'src/Mixed.ts', text: 'stale disk' });
        const other = b.open({ path: 'src/Mixed.ts', text: 'disk B' });
        expect(mirror.getText()).toBe('edit A');
        expect(other.getText()).toBe('disk B');
        other.update('edit B');
        expect(one.getText()).toBe('edit A');
        expect(getLanguageDocumentStore('ws', 'remote:server:ws', 'chat-a')).toBe(a);
        one.close(); mirror.close(); other.close();
    });

    it('isolates same-workspace buffers by concrete clone owner', () => {
        const first = getLanguageDocumentStore('ws-shared', 'remote:server-a:ws-shared');
        const second = getLanguageDocumentStore('ws-shared', 'remote:server-b:ws-shared');
        const local = getLanguageDocumentStore('ws-shared', null);

        expect(first).not.toBe(second);
        expect(first).not.toBe(local);
        expect(second).not.toBe(local);
        expect(getLanguageDocumentStore('ws-shared', 'remote:server-a:ws-shared')).toBe(first);
    });
});

describe('LanguageDocumentStore', () => {
    let client: FakeClient;
    let store: LanguageDocumentStore;

    beforeEach(() => {
        client = new FakeClient();
        store = new LanguageDocumentStore({ workspaceId: 'ws-1', client: client.asClient() });
    });

    describe('open and synchronize', () => {
        it('sends didOpen with the buffer once the host attaches', () => {
            const view = store.open({ path: 'src/a.ts', text: 'const a = 1;\n' });
            const attachment = client.get('src/a.ts');
            expect(attachment.notifications).toHaveLength(0);
            expect(view.getStatus()).toBe('detached');

            attachment.attach();

            expect(attachment.methods()).toEqual(['textDocument/didOpen']);
            expect(attachment.lastOf('textDocument/didOpen')).toEqual({
                textDocument: {
                    uri: 'coc-file://ws-1/src/a.ts',
                    languageId: 'typescript',
                    version: 1,
                    text: 'const a = 1;\n',
                },
            });
            expect(view.getStatus()).toBe('ready');
            expect(view.isReady()).toBe(true);
        });

        it('encodes the document URI the way the host bridge does', () => {
            store.open({ path: 'src/nested dir/héllo.ts', text: '' });
            client.get('src/nested dir/héllo.ts').attach();
            expect(client.get('src/nested dir/héllo.ts').lastOf('textDocument/didOpen')).toMatchObject({
                textDocument: { uri: browserDocumentUri('ws-1', 'src/nested dir/héllo.ts') },
            });
            expect(browserDocumentUri('ws-1', 'src/nested dir/héllo.ts')).toBe(
                'coc-file://ws-1/src/nested%20dir/h%C3%A9llo.ts',
            );
        });

        it('uses the fallback language id when the host reports none', () => {
            store.open({ path: 'a.txt', text: 'hi', fallbackLanguageId: 'plaintext' });
            client.get('a.txt').attach({ languageId: '' });
            expect(client.get('a.txt').lastOf('textDocument/didOpen')).toMatchObject({
                textDocument: { languageId: 'plaintext' },
            });
        });

        it('opens immediately when the attachment is already live', () => {
            const first = store.open({ path: 'src/a.ts', text: 'one' });
            client.get('src/a.ts').attach();
            first.close();
            // The fake keeps `info` set, standing in for a session that is still
            // up because another document holds it.
            const second = store.open({ path: 'src/a.ts', text: 'two' });
            expect(second.getStatus()).toBe('ready');
        });

        it('synchronizes the buffer with every server attached to the document', () => {
            FakeSocket.instances = [];
            const transport = new LanguageServerClient({
                workspaceId: 'ws-1',
                editingSessionId: 'session-a',
                createSocket: (url: string) => new FakeSocket(url),
            });
            const multiStore = new LanguageDocumentStore({ workspaceId: 'ws-1', client: transport });
            const view = multiStore.open({ path: 'src/main.cpp', text: 'int main() {}\n' });
            const socket = FakeSocket.instances[0];
            socket.open();
            const requestId = socket.sentOfType('lsp-attach')[0].requestId;
            const base = {
                type: 'lsp-attached',
                requestId,
                documentUri: 'coc-file://ws-1/src/main.cpp',
                languageId: 'cpp',
            };
            socket.emit({
                ...base,
                attachmentId: 'att-clangd',
                sessionKey: 'clangd-session',
                definitionId: 'clangd',
                displayName: 'clangd',
                state: readyState({ textDocumentSync: 2 }),
                complete: false,
            });
            socket.emit({
                ...base,
                attachmentId: 'att-symbols',
                sessionKey: 'symbols-session',
                definitionId: 'coc-symbols',
                displayName: 'Symbol Index',
                state: readyState({ textDocumentSync: 1 }),
                complete: true,
            });

            expect(socket.sentOfType('lsp-notify').map(({ attachmentId, method }) => ({ attachmentId, method })))
                .toEqual([
                    { attachmentId: 'att-clangd', method: 'textDocument/didOpen' },
                    { attachmentId: 'att-symbols', method: 'textDocument/didOpen' },
                ]);
            socket.emit({
                type: 'lsp-notification',
                sessionKey: 'clangd-session',
                method: 'textDocument/publishDiagnostics',
                params: { uri: view.uri, diagnostics: [diagnostic('semantic')] },
            });
            socket.emit({
                type: 'lsp-notification',
                sessionKey: 'symbols-session',
                method: 'textDocument/publishDiagnostics',
                params: { uri: view.uri, diagnostics: [diagnostic('index')] },
            });
            expect(view.getDiagnostics().map(({ message }) => message)).toEqual(['semantic', 'index']);

            multiStore.dispose();
            transport.dispose();
        });
    });

    describe('edits and versions', () => {
        it('increments the version on every change and sends full text by default', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();

            view.update('ab');
            view.update('abc');

            expect(view.getVersion()).toBe(3);
            expect(view.isDirty()).toBe(true);
            const changes = attachment.notifications.filter((n) => n.method === 'textDocument/didChange');
            expect(changes).toHaveLength(2);
            expect(changes[1].params).toEqual({
                textDocument: { uri: 'coc-file://ws-1/a.ts', version: 3 },
                contentChanges: [{ text: 'abc' }],
            });
        });

        it('forwards ranged changes when the server negotiated incremental sync', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach({ state: readyState({ textDocumentSync: 2 }) });

            const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } };
            view.update('ab', [{ range, rangeLength: 0, text: 'b' }]);

            expect(attachment.lastOf('textDocument/didChange')).toEqual({
                textDocument: { uri: 'coc-file://ws-1/a.ts', version: 2 },
                contentChanges: [{ range, rangeLength: 0, text: 'b' }],
            });
        });

        it('falls back to full text when the server only supports full sync', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach({ state: readyState({ textDocumentSync: 1 }) });

            view.update('ab', [
                { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, text: 'b' },
            ]);

            expect(attachment.lastOf('textDocument/didChange')).toMatchObject({
                contentChanges: [{ text: 'ab' }],
            });
        });

        it('forwards every ranged change even when Monaco reports the final text on each', () => {
            // An EditContext insert of "ab" applies both characters before the
            // first change event fires, so both events carry the final text.
            const view = store.open({ path: 'a.ts', text: '' });
            const attachment = client.get('a.ts');
            attachment.attach({ state: readyState({ textDocumentSync: 2 }) });

            const at = (character: number) => ({ start: { line: 0, character }, end: { line: 0, character } });
            view.update('ab', [{ range: at(0), rangeLength: 0, text: 'a' }]);
            view.update('ab', [{ range: at(1), rangeLength: 0, text: 'b' }]);

            const changes = attachment.notifications.filter((n) => n.method === 'textDocument/didChange');
            expect(changes.map((n) => n.params)).toEqual([
                { textDocument: { uri: 'coc-file://ws-1/a.ts', version: 2 }, contentChanges: [{ range: at(0), rangeLength: 0, text: 'a' }] },
                { textDocument: { uri: 'coc-file://ws-1/a.ts', version: 3 }, contentChanges: [{ range: at(1), rangeLength: 0, text: 'b' }] },
            ]);
        });

        it('ignores an update that does not change the text', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            client.get('a.ts').attach();
            view.update('a');
            expect(view.getVersion()).toBe(1);
            expect(client.get('a.ts').methods()).toEqual(['textDocument/didOpen']);
        });

        it('buffers edits made while detached and replays the result, not the edits', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            attachment.detach('crashed');

            view.update('ab');
            view.update('abc');
            expect(attachment.methods()).toEqual(['textDocument/didOpen']);

            attachment.attach();

            expect(attachment.methods()).toEqual(['textDocument/didOpen', 'textDocument/didOpen']);
            const replay = attachment.lastOf('textDocument/didOpen') as { textDocument: Record<string, unknown> };
            expect(replay.textDocument.text).toBe('abc');
            // Versions keep climbing across the reconnect so a late reply from
            // the dead session can still be told apart.
            expect(replay.textDocument.version).toBe(4);
            expect(view.getVersion()).toBe(4);
        });
    });

    describe('saving and disk changes', () => {
        it('sends didSave only after the caller reports a successful write', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            view.update('ab');
            expect(attachment.methods()).not.toContain('textDocument/didSave');

            view.markSaved();

            expect(attachment.lastOf('textDocument/didSave')).toEqual({
                textDocument: { uri: 'coc-file://ws-1/a.ts' },
            });
            expect(view.isDirty()).toBe(false);
        });

        it('includes the text on save when the server asked for it', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach({ state: readyState({ textDocumentSync: { change: 1, save: { includeText: true } } }) });
            view.update('ab');
            view.markSaved();
            expect(attachment.lastOf('textDocument/didSave')).toEqual({
                textDocument: { uri: 'coc-file://ws-1/a.ts' },
                text: 'ab',
            });
        });

        it('refuses to let disk text overwrite a dirty buffer', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            client.get('a.ts').attach();
            view.update('user edit');

            expect(view.setDiskText('from disk')).toBe(false);
            expect(view.getText()).toBe('user edit');
        });

        it('accepts disk text into a clean buffer and keeps it clean', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();

            expect(view.setDiskText('from disk')).toBe(true);
            expect(view.getText()).toBe('from disk');
            expect(view.isDirty()).toBe(false);
            expect(attachment.lastOf('textDocument/didChange')).toMatchObject({
                contentChanges: [{ text: 'from disk' }],
            });
        });
    });

    describe('views and reference counting', () => {
        it('shares one buffer between two views of the same file', () => {
            const explorer = store.open({ path: 'a.ts', text: 'a' });
            const panel = store.open({ path: 'a.ts', text: 'stale text from disk' });
            client.get('a.ts').attach();

            explorer.update('edited');

            expect(panel.getText()).toBe('edited');
            expect(panel.getVersion()).toBe(explorer.getVersion());
            expect(store.documentCount).toBe(1);
        });

        it('keeps the document open while another view still holds it', () => {
            const explorer = store.open({ path: 'a.ts', text: 'a' });
            const panel = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();

            explorer.close();

            expect(attachment.methods()).not.toContain('textDocument/didClose');
            expect(attachment.released).toBe(false);
            expect(panel.isReady()).toBe(true);

            panel.close();

            expect(attachment.methods()).toContain('textDocument/didClose');
            expect(attachment.released).toBe(true);
            expect(store.documentCount).toBe(0);
        });

        it('closes once even when a view is closed twice', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            view.close();
            view.close();
            expect(attachment.methods().filter((m) => m === 'textDocument/didClose')).toHaveLength(1);
        });

        it('stops sending for a closed document', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            view.close();
            const after = attachment.notifications.length;

            view.update('later');
            view.markSaved();

            expect(attachment.notifications).toHaveLength(after);
        });
    });

    describe('diagnostics', () => {
        it('routes published diagnostics to the matching document only', () => {
            const a = store.open({ path: 'a.ts', text: 'a' });
            const b = store.open({ path: 'b.ts', text: 'b' });
            client.get('a.ts').attach();
            client.get('b.ts').attach();
            const seen: LspDiagnostic[][] = [];
            a.onDiagnostics((diagnostics) => seen.push(diagnostics));

            // Diagnostics are session-wide, so b's results reach a's listener too.
            client.get('a.ts').notify('textDocument/publishDiagnostics', {
                uri: 'coc-file://ws-1/b.ts',
                diagnostics: [diagnostic('other file')],
            });
            expect(seen).toHaveLength(0);
            expect(a.getDiagnostics()).toEqual([]);

            client.get('a.ts').notify('textDocument/publishDiagnostics', {
                uri: 'coc-file://ws-1/a.ts',
                diagnostics: [diagnostic('mine')],
            });

            expect(seen).toHaveLength(1);
            expect(a.getDiagnostics()).toEqual([diagnostic('mine')]);
            expect(b.getDiagnostics()).toEqual([]);
        });

        it('drops diagnostics for a version the user has already replaced', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            view.update('ab');

            attachment.notify('textDocument/publishDiagnostics', {
                uri: 'coc-file://ws-1/a.ts',
                version: 1,
                diagnostics: [diagnostic('stale')],
            });

            expect(view.getDiagnostics()).toEqual([]);
        });

        it('clears diagnostics when the host session goes away', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            attachment.notify('textDocument/publishDiagnostics', {
                uri: 'coc-file://ws-1/a.ts',
                diagnostics: [diagnostic('boom')],
            });
            expect(view.getDiagnostics()).toHaveLength(1);

            attachment.detach('evicted');

            expect(view.getDiagnostics()).toEqual([]);
            expect(view.getStatus()).toBe('detached');
        });
    });

    describe('status and unavailability', () => {
        it('keeps the buffer usable when the host refuses language support', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.reportUnavailable('disabled', 'Language support is disabled for this workspace.');

            expect(view.getStatus()).toBe('unavailable');
            expect(view.isReady()).toBe(false);

            view.update('still editable');

            expect(view.getText()).toBe('still editable');
            expect(view.getVersion()).toBe(1);
            expect(attachment.notifications).toHaveLength(0);
        });

        it('reports the host session state through onStatus', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            const snapshots: string[] = [];
            view.onStatus((snapshot) => snapshots.push(snapshot.status));

            attachment.attach();
            attachment.status({ status: 'reconnecting', definitionId: 'typescript', displayName: 'TypeScript' });

            expect(snapshots).toContain('ready');
            expect(view.getSnapshot().state?.status).toBe('reconnecting');
            expect(view.getSnapshot().displayName).toBe('TypeScript');
        });

        it('replays into a server that handshook after the document attached', () => {
            // Lazy startup: the host answers `lsp-attached` before the process
            // is up, so the opening `didOpen` never reached a server. The first
            // ready generation is the cue to send the buffer again.
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach({
                state: { status: 'starting', definitionId: 'typescript', displayName: 'TypeScript', generation: 0 },
            });
            view.update('ab');

            attachment.status(readyState());

            expect(attachment.methods()).toEqual([
                'textDocument/didOpen',
                'textDocument/didChange',
                'textDocument/didOpen',
            ]);
            const replay = attachment.lastOf('textDocument/didOpen') as { textDocument: Record<string, unknown> };
            expect(replay.textDocument.text).toBe('ab');
            expect(replay.textDocument.version).toBe(3);
        });

        it('replays after a crash restart that kept the attachment alive', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();
            view.update('ab');
            attachment.notify('textDocument/publishDiagnostics', {
                uri: 'coc-file://ws-1/a.ts',
                diagnostics: [diagnostic('stale')],
            });

            attachment.status(readyState({ textDocumentSync: 1 }, 2));

            const replay = attachment.lastOf('textDocument/didOpen') as { textDocument: Record<string, unknown> };
            expect(replay.textDocument.text).toBe('ab');
            expect(replay.textDocument.version).toBe(3);
            // The dead process's findings do not describe the new one's view.
            expect(view.getDiagnostics()).toEqual([]);
        });

        it('does not replay for a status update from the generation it opened on', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();

            attachment.status(readyState());
            attachment.status(readyState());

            expect(attachment.methods()).toEqual(['textDocument/didOpen']);
            expect(view.getVersion()).toBe(1);
        });

        it('waits for ready before replaying, so the buffer is not dropped again', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            attachment.attach();

            attachment.status({
                status: 'reconnecting',
                definitionId: 'typescript',
                displayName: 'TypeScript',
                generation: 1,
            });

            expect(attachment.methods()).toEqual(['textDocument/didOpen']);
            expect(view.getSnapshot().state?.status).toBe('reconnecting');
        });

        it('fires onSynchronized after each replay', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            const attachment = client.get('a.ts');
            const synchronized = vi.fn();
            view.onSynchronized(synchronized);

            attachment.attach();
            attachment.detach('crashed');
            attachment.attach();

            expect(synchronized).toHaveBeenCalledTimes(2);
        });
    });

    describe('requests', () => {
        it('fills in the document URI for position requests', async () => {
            const view = store.open({ path: 'src/a.ts', text: 'a' });
            const attachment = client.get('src/a.ts');
            attachment.attach();

            await view.sendRequest('textDocument/hover', view.documentParams({ position: { line: 2, character: 4 } }));

            expect(attachment.requests).toEqual([
                {
                    method: 'textDocument/hover',
                    params: { position: { line: 2, character: 4 }, textDocument: { uri: 'coc-file://ws-1/src/a.ts' } },
                },
            ]);
        });
    });

    describe('restart', () => {
        it('hands the retry to the transport without touching the buffer', () => {
            const view = store.open({ path: 'src/a.ts', text: 'const a = 1;' });
            const attachment = client.get('src/a.ts');
            attachment.attach();
            view.update('const a = 2;');

            view.restart();

            expect(attachment.restarts).toBe(1);
            // The unsaved edit is the whole reason a restart replays rather
            // than reopening from disk.
            expect(view.getText()).toBe('const a = 2;');
            expect(view.isDirty()).toBe(true);
        });

        it('replays the current buffer into the server the restart produced', () => {
            const view = store.open({ path: 'src/a.ts', text: 'const a = 1;' });
            const attachment = client.get('src/a.ts');
            attachment.attach();
            view.update('const a = 2;');
            view.restart();

            // The host restarted: same attachment, new handshake generation.
            attachment.status(readyState({ textDocumentSync: 1 }, 2));

            const opened = attachment.lastOf('textDocument/didOpen') as any;
            expect(opened.textDocument.text).toBe('const a = 2;');
            expect(opened.textDocument.version).toBeGreaterThan(1);
        });

        it('does nothing once the document is closed', () => {
            const view = store.open({ path: 'src/a.ts', text: 'a' });
            const attachment = client.get('src/a.ts');
            attachment.attach();

            view.close();
            view.restart();

            expect(attachment.restarts).toBe(0);
        });
    });

    describe('store lifecycle', () => {
        it('normalizes paths so two spellings share one document', () => {
            store.open({ path: 'src/a.ts', text: 'a' });
            store.open({ path: '/src/a.ts', text: 'a' });
            expect(store.documentCount).toBe(1);
        });

        it('peeks without taking a reference', () => {
            const view = store.open({ path: 'a.ts', text: 'a' });
            expect(store.peek('a.ts')?.text).toBe('a');
            view.close();
            expect(store.peek('a.ts')).toBeNull();
        });

        it('closes every document on dispose', () => {
            store.open({ path: 'a.ts', text: 'a' });
            store.open({ path: 'b.ts', text: 'b' });
            client.get('a.ts').attach();
            client.get('b.ts').attach();

            store.dispose();

            expect(client.get('a.ts').methods()).toContain('textDocument/didClose');
            expect(client.get('a.ts').released).toBe(true);
            expect(client.get('b.ts').released).toBe(true);
            expect(store.documentCount).toBe(0);
            expect(() => store.open({ path: 'a.ts', text: 'a' })).toThrow(/disposed/);
        });
    });
});

describe('LanguageDocumentStore in container mode', () => {
    // The real transport client here, not `FakeClient`: the point is that the
    // store's first snapshot already says "unavailable" because the client
    // refused the attachment without a socket.
    const originalConfig = (window as unknown as Record<string, unknown>).__DASHBOARD_CONFIG__;

    beforeEach(() => {
        FakeSocket.instances = [];
        (window as unknown as Record<string, unknown>).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            containerMode: true,
        };
    });

    afterEach(() => {
        (window as unknown as Record<string, unknown>).__DASHBOARD_CONFIG__ = originalConfig;
    });

    it('opens a document as unavailable, with no socket and no buffer loss', () => {
        const client = new LanguageServerClient({
            workspaceId: 'ws-1',
            editingSessionId: 'session-a',
            createSocket: (url: string) => new FakeSocket(url),
        });
        const store = new LanguageDocumentStore({ workspaceId: 'ws-1', client });

        const view = store.open({ path: 'src/a.ts', text: 'const a = 1;\n', fallbackLanguageId: 'typescript' });

        expect(FakeSocket.instances).toHaveLength(0);
        expect(view.getStatus()).toBe('unavailable');
        expect(view.isReady()).toBe(false);
        expect(view.getSnapshot().unavailable?.reason).toBe(CONTAINER_UNSUPPORTED_REASON);
        // The editor still owns the text; only language support is missing.
        expect(view.getText()).toBe('const a = 1;\n');

        view.update('const a = 2;\n');
        expect(view.getText()).toBe('const a = 2;\n');
        expect(view.getStatus()).toBe('unavailable');

        store.dispose();
        client.dispose();
    });
});

/**
 * A file with Windows line endings has to reach the server exactly as the user
 * sees it. The store never parses text, so what these cases guard is that it
 * never rewrites it either: a `\r` dropped on the way out, or a replay that
 * hands a replacement process `\n` for a buffer Monaco still holds as `\r\n`,
 * puts every position the server computes one character off per line.
 */
describe('CRLF buffers', () => {
    const CRLF = 'export const a = 1;\r\nexport const b = 2;\r\n';
    let client: FakeClient;
    let store: LanguageDocumentStore;

    beforeEach(() => {
        client = new FakeClient();
        store = new LanguageDocumentStore({ workspaceId: 'ws-1', client: client.asClient() });
    });

    it('opens with the terminators intact', () => {
        store.open({ path: 'src/crlf.ts', text: CRLF });
        client.get('src/crlf.ts').attach();
        expect(client.get('src/crlf.ts').lastOf('textDocument/didOpen')).toMatchObject({
            textDocument: { text: CRLF, version: 1 },
        });
    });

    it('forwards a ranged edit spanning the terminator untouched', () => {
        const view = store.open({ path: 'src/crlf.ts', text: CRLF });
        const attachment = client.get('src/crlf.ts');
        attachment.attach({ state: readyState({ textDocumentSync: 2 }) });

        // The user pressed Enter at the end of the file: Monaco inserted the
        // model's own `\r\n`, and that is what the server has to receive.
        const range = { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } };
        view.update(`${CRLF}export const c = 3;\r\n`, [
            { range, rangeLength: 0, text: 'export const c = 3;\r\n' },
        ]);

        expect(attachment.lastOf('textDocument/didChange')).toEqual({
            textDocument: { uri: 'coc-file://ws-1/src/crlf.ts', version: 2 },
            contentChanges: [{ range, rangeLength: 0, text: 'export const c = 3;\r\n' }],
        });
    });

    it('replays the CRLF buffer into a replacement process', () => {
        const view = store.open({ path: 'src/crlf.ts', text: CRLF });
        const attachment = client.get('src/crlf.ts');
        attachment.attach({ state: readyState({ textDocumentSync: 1 }) });
        const edited = `${CRLF}export const c = 3;\r\n`;
        view.update(edited);

        // The server crashed and came back: a full-text replay is the only
        // thing the new process will ever know about this document.
        attachment.status(readyState({ textDocumentSync: 1 }, 2));

        const replayed = attachment.lastOf('textDocument/didOpen') as {
            textDocument: { text: string; version: number };
        };
        expect(replayed.textDocument.text).toBe(edited);
        expect(replayed.textDocument.text.split('\r\n')).toHaveLength(4);
        expect(replayed.textDocument.text.match(/\r/g)).toHaveLength(3);
        expect(replayed.textDocument.version).toBeGreaterThan(2);
        expect(view.getText()).toBe(edited);
    });

    it('sends the CRLF text back on save when the server asked for it', () => {
        const view = store.open({ path: 'src/crlf.ts', text: CRLF });
        const attachment = client.get('src/crlf.ts');
        attachment.attach({ state: readyState({ textDocumentSync: { change: 1, save: { includeText: true } } }) });

        view.markSaved(CRLF);

        expect(attachment.lastOf('textDocument/didSave')).toEqual({
            textDocument: { uri: 'coc-file://ws-1/src/crlf.ts' },
            text: CRLF,
        });
    });

    it('keeps a diagnostic on the line the server named', () => {
        const view = store.open({ path: 'src/crlf.ts', text: CRLF });
        const attachment = client.get('src/crlf.ts');
        attachment.attach();

        const character = CRLF.split('\r\n')[1].indexOf('b');
        attachment.notify('textDocument/publishDiagnostics', {
            uri: 'coc-file://ws-1/src/crlf.ts',
            diagnostics: [
                {
                    range: { start: { line: 1, character }, end: { line: 1, character: character + 1 } },
                    message: 'Unused declaration.',
                },
            ],
        });

        expect(view.getDiagnostics()[0].range.start).toEqual({ line: 1, character });
        expect(toMarkers(view.getDiagnostics())[0]).toMatchObject({
            startLineNumber: 2,
            startColumn: character + 1,
        });
    });
});
