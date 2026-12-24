/**
 * Contract tests for the notes files boundary: that the wrapper marshals
 * paths, comments, attachments, bindings and search scopes and turns refusals
 * into `NoteRequestError`. `rust/core/tests/notes_files.rs` replays the
 * recorded behaviour.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    addNoteComment, createNoteSearchScopes, mutateNoteComment, NativeDatabase, newNoteComment, NoteChatBindingStore, noteAttachmentFile, NoteRequestError, type NoteRootRequest,
    noteSectionPath, normalizeRelativeNotePath, readNoteComments, saveNoteAttachment,
} from '../src';

let base: string;
let request: NoteRootRequest;
let notes: string;

beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'notes-files-')));
    request = { dataDir: path.join(base, 'data'), workspaceId: 'ws', workspaceRoot: path.join(base, 'repo') };
    notes = path.join(base, 'data', 'repos', 'ws', 'notes');
    fs.mkdirSync(notes, { recursive: true });
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const refusal = (work: Promise<unknown>) => work.then(() => { throw new Error('not refused'); }, err => {
    expect(err).toBeInstanceOf(NoteRequestError);
    return { error: err.message, statusCode: err.statusCode };
});

describe('comments', () => {
    it('makes, writes and reads a comment', async () => {
        const anchor = { quotedText: 'q', prefix: 'p', suffix: 's', extra: 1 };
        const comment = newNoteComment<{ id: string; createdAt: string }>({ anchor, comment: 'hé\u2028' });
        if ('error' in comment) throw new Error(comment.error);
        expect(comment).toEqual({
            id: expect.stringMatching(/^[0-9a-f-]{36}$/), selectedText: 'q', comment: 'hé\u2028', status: 'open',
            anchor: { quotedText: 'q', prefix: 'p', suffix: 's' }, createdAt: comment.createdAt, updatedAt: comment.createdAt,
        });
        expect(new Date(comment.createdAt).toISOString()).toBe(comment.createdAt);

        expect(await readNoteComments(request, 'a.md')).toEqual([]);
        await addNoteComment(request, 'a.md', comment);
        expect(await readNoteComments(request, 'a.md')).toEqual([comment]);
        expect(fs.readFileSync(path.join(notes, 'a.md.comments.json'), 'utf8'))
            .toBe(JSON.stringify({ version: 2, comments: [comment] }, null, 2));
    });

    it('edits one comment', async () => {
        await addNoteComment(request, 'edit.md', { id: 'c1', comment: 'one' });
        const edited = await mutateNoteComment(request, 'edit.md', 'c1', { op: 'update', updates: { comment: 'two' } });
        expect(edited).toMatchObject({ comment: { id: 'c1', comment: 'two' } });
        expect(await readNoteComments(request, 'edit.md')).toEqual([(edited as { comment: object }).comment]);
        expect(await mutateNoteComment(request, 'edit.md', 'gone', { op: 'delete' })).toEqual({ error: 'Comment not found', status: 404 });
    });

    it('keeps every comment added at once', async () => {
        const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
        await Promise.all(ids.map(id => addNoteComment(request, 'busy.md', { id })));
        expect((await readNoteComments<{ id: string }>(request, 'busy.md')).map(c => c.id).sort()).toEqual([...ids].sort());
    });

    it('says what a body is missing', () => {
        expect(newNoteComment({ comment: 'x' })).toEqual({ error: 'Missing or invalid required field: anchor' });
    });

    it('fails with the engine\'s error for a file that is not JSON', async () => {
        fs.writeFileSync(path.join(notes, 'broken.md.comments.json'), '{oops');
        await expect(readNoteComments(request, 'broken.md')).rejects.toThrow(SyntaxError);
        await expect(addNoteComment(request, 'broken.md', {})).rejects.toThrow(SyntaxError);
    });

    it('refuses an unknown root', async () => {
        const nowhere = { ...request, root: 'nope' };
        expect(await refusal(readNoteComments(nowhere, 'a.md'))).toMatchObject({ statusCode: expect.any(Number) });
        expect(await refusal(addNoteComment(nowhere, 'a.md', {}))).toMatchObject({ statusCode: expect.any(Number) });
    });
});

describe('attachments', () => {
    it('stores bytes and finds them again', async () => {
        const data = Buffer.from([0, 255, 1, 128]);
        const saved = await saveNoteAttachment(request, 'Pic.JPEG', data);
        expect(saved).toEqual({ path: expect.stringMatching(/^\.attachments\/[0-9a-f-]{36}\.jpg$/), rootId: 'default' });
        const file = await noteAttachmentFile(request, saved.path);
        expect(file).toBe(path.join(notes, ...saved.path.split('/')));
        expect(fs.readFileSync(file)).toEqual(data);
    });

    it('refuses other types and other folders', async () => {
        expect(await refusal(saveNoteAttachment(request, 'a.txt', Buffer.alloc(1)))).toMatchObject({ statusCode: 400 });
        expect(await refusal(noteAttachmentFile(request, 'a.md')))
            .toEqual({ error: 'Access denied: path must be within .attachments directory', statusCode: 403 });
    });
});

describe('note paths', () => {
    it('normalizes strings and rejects everything else', () => {
        expect(normalizeRelativeNotePath('a\\b//c.md')).toBe('a/b/c.md');
        for (const bad of ['', '/a', 'a/../b', undefined, null, 5]) expect(normalizeRelativeNotePath(bad)).toBeNull();
        expect(noteSectionPath('a/b/c.md')).toBe('a/b');
        expect(noteSectionPath('c.md')).toBeNull();
    });
});

describe('chat bindings', () => {
    it('keeps rows on the shared database', () => {
        const db = new NativeDatabase(path.join(base, 'bindings.db'));
        try {
            db.exec(`CREATE TABLE note_chat_bindings (
                workspace_id TEXT NOT NULL, note_path TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL,
                PRIMARY KEY (workspace_id, note_path))`);
            const store = new NoteChatBindingStore(db);
            store.bind('ws', 'a/b.md', 't1');
            expect(store.get('ws', 'a/b.md')).toEqual({ taskId: 't1', createdAt: expect.stringMatching(/Z$/) });
            expect(store.get('ws', 'none.md')).toBeUndefined();
            expect(store.renamePrefix('ws', 'a', 'z')).toBe(1);
            expect(Object.keys(store.list('ws'))).toEqual(['z/b.md']);
            expect(store.unbindByTask('ws', 't1')).toBe(1);
            expect(store.unbind('ws', 'z/b.md')).toBe(false);
        } finally {
            db.close();
        }
    });
});

describe('search scopes', () => {
    it('opens a scope once and says what to refresh', () => {
        const scopes = createNoteSearchScopes();
        const scope = { workspaceId: 'ws', rootId: 'default', absolutePath: notes, isDefault: true };
        const opened = scopes.open(scope);
        expect(opened).toMatchObject({ created: true, absolutePath: notes });
        expect(opened.closed).toBeUndefined();
        expect(scopes.open(scope)).toMatchObject({ scope: opened.scope, created: false });

        expect(scopes.changed(opened.scope, ['a.md'], false)).toEqual({ files: ['a.md'] });
        expect(scopes.changed(opened.scope, ['folder'], false)).toBeNull();
        expect(scopes.refreshed(opened.scope, false)?.files).toBeUndefined();
        expect(scopes.refreshed(opened.scope, false)).toBeNull();

        expect(scopes.evictWorkspace('ws')).toEqual([opened.scope]);
        expect(() => scopes.open(scope)).toThrow("Notes search workspace 'ws' is unavailable");
    });
});
