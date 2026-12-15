/**
 * Note and section chat bindings over FileService: ListFiles note_chats lists
 * them, UpdateFile mask "note_chat" binds an existing chat to a note or folder
 * (widening a note chat to its section) or clears a binding.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { FileService, RootKind } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { createNoteChatOps } from '../../src/server/notes/note-chat-binding-ops';
import { NoteChatBindingStore } from '../../src/server/notes/note-chat-binding-store';
import { registerFileService } from '../../src/server/rpc/file-service';

const WS = 'ws-notes';
const root = { kind: RootKind.NOTES, id: WS };

describe('note chat bindings on FileService', () => {
    let db: Database;
    let bindings: NoteChatBindingStore;
    let files: ReturnType<typeof client>;

    function client(withNoteChats = true) {
        return createClient(FileService, createRouterTransport(router => {
            registerFileService(router, {
                getLocalBaseUrl: () => 'http://127.0.0.1:1',
                notes: {} as never,
                repos: {} as never,
                projectFiles: {} as never,
                ...(withNoteChats ? { noteChats: createNoteChatOps(() => db) } : {}),
            });
        }));
    }

    const bind = (path: string, chatId: string) =>
        files.updateFile({ root, path, file: { noteChat: { chatId } }, updateMask: { paths: ['note_chat'] } });

    beforeAll(() => {
        db = new Database(':memory:');
        initializeDatabase(db);
        bindings = new NoteChatBindingStore(db);
        files = client();
    });

    afterAll(() => {
        db.close();
    });

    beforeEach(() => {
        db.prepare('DELETE FROM note_chat_bindings').run();
    });

    describe('UpdateFile note_chat', () => {
        it('binds an existing task to a folder key so the section chat resolves', async () => {
            const { file } = await bind('MultiModal', 'task-a');
            expect(file?.path).toBe('MultiModal');
            expect(file?.noteChat?.chatId).toBe('task-a');
            expect(file?.noteChat?.createdAt).toBeDefined();
            expect(bindings.get(WS, 'MultiModal')!.taskId).toBe('task-a');
        });

        it('leaves the original per-note row in place: both keys reach the same chat', async () => {
            bindings.bind(WS, 'MultiModal/a.md', 'task-a');
            await bind('MultiModal', 'task-a');
            expect(bindings.get(WS, 'MultiModal/a.md')!.taskId).toBe('task-a');
            expect(bindings.get(WS, 'MultiModal')!.taskId).toBe('task-a');
        });

        it('overwrites an existing row at the same key', async () => {
            bindings.bind(WS, 'MultiModal', 'task-old');
            await bind('MultiModal', 'task-new');
            expect(bindings.get(WS, 'MultiModal')!.taskId).toBe('task-new');
        });

        it('normalizes the path before binding', async () => {
            await bind('MultiModal\\sub', 'task-a');
            expect(bindings.get(WS, 'MultiModal/sub')!.taskId).toBe('task-a');
        });

        it.each(['../escape', '', '/abs/path'])('rejects the path %j', async (path) => {
            await expect(bind(path, 'task-a')).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('clears a binding when chat_id is empty', async () => {
            bindings.bind(WS, 'MultiModal', 'task-a');
            const { file } = await bind('MultiModal', '  ');
            expect(file?.noteChat).toBeUndefined();
            expect(bindings.get(WS, 'MultiModal')).toBeUndefined();
        });

        it('is updated on its own and only on notes roots', async () => {
            await expect(files.updateFile({ root, path: 'a.md', file: { noteChat: { chatId: 't' } }, updateMask: { paths: ['note_chat', 'path'] } }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(files.updateFile({ root: { kind: RootKind.REPO, id: WS }, path: 'a.md', file: { noteChat: { chatId: 't' } }, updateMask: { paths: ['note_chat'] } }))
                .rejects.toMatchObject({ code: Code.InvalidArgument });
        });
    });

    describe('ListFiles note_chats', () => {
        it('lists note and folder bindings with their chats', async () => {
            bindings.bind(WS, 'a.md', 'task-1');
            await bind('MultiModal', 'task-2');
            const { files: listed } = await files.listFiles({ root, noteChats: true });
            const byPath = Object.fromEntries(listed.map(f => [f.path, f.noteChat?.chatId]));
            expect(byPath).toEqual({ 'a.md': 'task-1', MultiModal: 'task-2' });
        });

        it('is scoped to the root workspace', async () => {
            bindings.bind('other-ws', 'a.md', 'task-1');
            expect((await files.listFiles({ root, noteChats: true })).files).toEqual([]);
        });
    });

    it('is Unimplemented on a server without note chat bindings', async () => {
        await expect(client(false).listFiles({ root, noteChats: true })).rejects.toMatchObject({ code: Code.Unimplemented });
    });
});
