/**
 * Verifies the shared CRUD methods in BaseCommentsManager:
 *   - getComments / getComment
 *   - writeComments (documents table record per key)
 *   - the one-time legacy JSON folder import
 *   - addCommentCore (UUID + timestamp generation)
 *   - updateComment
 *   - deleteComment
 *   - addReply
 *
 * Also verifies the shared isValidWorkspaceId guard.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { sharedTestDatabase } from '../helpers/test-database';
import {
    BaseCommentsManager,
    isValidWorkspaceId,
    type BaseComment,
    type BaseReply,
} from '../../src/server/tasks/comments/base-comments-manager';

// ============================================================================
// Minimal concrete implementation for testing
// ============================================================================

interface TestComment extends BaseComment {
    text: string;
}

interface TestReply extends BaseReply {
    // inherits id, author, text, createdAt, isAI
}

class TestManager extends BaseCommentsManager<TestComment, TestReply> {
    constructor(db: NativeDatabase, dataDir: string) {
        super(db, dataDir, 'test-comments');
    }

    /** Every stored key in the workspace (exposes the protected listing). */
    keys(wsId: string): string[] {
        return this.listRecords(wsId).map(([key]) => key);
    }

    async exposedAddCommentCore(
        wsId: string,
        key: string,
        data: Omit<TestComment, 'id' | 'createdAt' | 'updatedAt'>
    ): Promise<TestComment> {
        return this.addCommentCore(wsId, key, data);
    }
}

// ============================================================================
// Helpers
// ============================================================================

function makeCommentData(overrides: Partial<Omit<TestComment, 'id' | 'createdAt' | 'updatedAt'>> = {}) {
    return {
        text: 'hello world',
        replies: undefined,
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('isValidWorkspaceId', () => {
    it('accepts alphanumeric IDs', () => {
        expect(isValidWorkspaceId('ws1')).toBe(true);
        expect(isValidWorkspaceId('workspace123')).toBe(true);
    });

    it('accepts hyphens and underscores', () => {
        expect(isValidWorkspaceId('ws-kss6a7')).toBe(true);
        expect(isValidWorkspaceId('ws_kss6a7')).toBe(true);
    });

    it('rejects path traversal with ..', () => {
        expect(isValidWorkspaceId('../etc')).toBe(false);
        expect(isValidWorkspaceId('ws/../evil')).toBe(false);
    });

    it('rejects slashes', () => {
        expect(isValidWorkspaceId('ws/bad')).toBe(false);
        expect(isValidWorkspaceId('ws\\bad')).toBe(false);
    });

    it('rejects empty string', () => {
        expect(isValidWorkspaceId('')).toBe(false);
    });

    it('rejects IDs with spaces', () => {
        expect(isValidWorkspaceId('ws id')).toBe(false);
    });
});

describe('BaseCommentsManager', () => {
    let tmpDir: string;
    let manager: TestManager;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-base-manager-'));
        manager = new TestManager(sharedTestDatabase(tmpDir), tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // ------------------------------------------------------------------
    // getComments / writeComments
    // ------------------------------------------------------------------

    describe('getComments', () => {
        it('returns [] when the key has no record', async () => {
            expect(await manager.getComments('ws1', 'missing-key')).toEqual([]);
        });
    });

    describe('writeComments', () => {
        const comment: TestComment = {
            id: 'c1',
            text: 'hello',
            createdAt: '2024-01-01T00:00:00.000Z',
            updatedAt: '2024-01-01T00:00:00.000Z',
        };

        it('stores the comments under the key, visible to a new manager', async () => {
            await manager.writeComments('ws1', 'key1', [comment]);
            const fresh = new TestManager(sharedTestDatabase(tmpDir), tmpDir);
            expect((await fresh.getComments('ws1', 'key1')).map(c => c.text)).toEqual(['hello']);
            expect(fresh.keys('ws1')).toEqual(['key1']);
        });

        it('removes the record when written with an empty list', async () => {
            await manager.writeComments('ws1', 'key1', [comment]);
            await manager.writeComments('ws1', 'key1', []);
            expect(manager.keys('ws1')).toEqual([]);
        });

        it('keeps workspaces apart', async () => {
            await manager.writeComments('ws1', 'key1', [comment]);
            expect(await manager.getComments('ws2', 'key1')).toEqual([]);
        });
    });

    // ------------------------------------------------------------------
    // Legacy JSON import
    // ------------------------------------------------------------------

    describe('legacy JSON import', () => {
        const legacyDir = () => path.join(tmpDir, 'repos', 'ws1', 'test-comments');

        function writeLegacy(name: string, content: string): void {
            fs.mkdirSync(legacyDir(), { recursive: true });
            fs.writeFileSync(path.join(legacyDir(), name), content, 'utf8');
        }

        it('imports every readable file, skips corrupted ones and keeps the folder as a backup', async () => {
            writeLegacy('k1.json', JSON.stringify({ comments: [{ id: 'a', text: 'one', createdAt: 't', updatedAt: 't' }], settings: {} }));
            writeLegacy('bad.json', 'NOT JSON');
            writeLegacy('empty.json', JSON.stringify({ comments: [] }));

            expect((await manager.getComments('ws1', 'k1')).map(c => c.text)).toEqual(['one']);
            expect(manager.keys('ws1')).toEqual(['k1']);
            expect(fs.existsSync(legacyDir())).toBe(false);
            expect(fs.existsSync(path.join(`${legacyDir()}.imported`, 'k1.json'))).toBe(true);
        });

        it('does not overwrite a record that already exists', async () => {
            await manager.writeComments('ws1', 'k1', [{ id: 'db', text: 'from db', createdAt: 't', updatedAt: 't' }]);
            writeLegacy('k1.json', JSON.stringify({ comments: [{ id: 'file', text: 'from file', createdAt: 't', updatedAt: 't' }] }));

            const fresh = new TestManager(sharedTestDatabase(tmpDir), tmpDir);
            expect((await fresh.getComments('ws1', 'k1')).map(c => c.text)).toEqual(['from db']);
        });
    });

    // ------------------------------------------------------------------
    // addCommentCore
    // ------------------------------------------------------------------

    describe('addCommentCore', () => {
        it('assigns a UUID id', async () => {
            const comment = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            expect(comment.id).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
            );
        });

        it('sets createdAt and updatedAt to now', async () => {
            const before = Date.now();
            const comment = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            const after = Date.now();
            expect(new Date(comment.createdAt).getTime()).toBeGreaterThanOrEqual(before);
            expect(new Date(comment.createdAt).getTime()).toBeLessThanOrEqual(after);
            expect(comment.createdAt).toBe(comment.updatedAt);
        });

        it('persists comment so subsequent getComments returns it', async () => {
            await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'first' }));
            const comments = await manager.getComments('ws1', 'k');
            expect(comments).toHaveLength(1);
            expect(comments[0].text).toBe('first');
        });

        it('accumulates multiple comments', async () => {
            await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'a' }));
            await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'b' }));
            const comments = await manager.getComments('ws1', 'k');
            expect(comments).toHaveLength(2);
        });
    });

    // ------------------------------------------------------------------
    // getComment
    // ------------------------------------------------------------------

    describe('getComment', () => {
        it('returns the correct comment by ID', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'x' }));
            const found = await manager.getComment('ws1', 'k', c.id);
            expect(found?.text).toBe('x');
        });

        it('returns null for an unknown ID', async () => {
            await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            const found = await manager.getComment('ws1', 'k', 'nonexistent');
            expect(found).toBeNull();
        });
    });

    // ------------------------------------------------------------------
    // updateComment
    // ------------------------------------------------------------------

    describe('updateComment', () => {
        it('returns null for unknown ID', async () => {
            const result = await manager.updateComment('ws1', 'k', 'bad-id', { text: 'new' });
            expect(result).toBeNull();
        });

        it('updates the specified fields', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'old' }));
            const updated = await manager.updateComment('ws1', 'k', c.id, { text: 'new' });
            expect(updated?.text).toBe('new');
        });

        it('advances updatedAt but preserves createdAt', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            await new Promise(r => setTimeout(r, 10));
            const updated = await manager.updateComment('ws1', 'k', c.id, { text: 'changed' });
            expect(updated?.createdAt).toBe(c.createdAt);
            expect(updated?.updatedAt).not.toBe(c.updatedAt);
        });

        it('cannot override id or createdAt via updates', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            const updated = await manager.updateComment('ws1', 'k', c.id, {
                id: 'hacked-id',
                createdAt: '1970-01-01T00:00:00.000Z',
            } as any);
            expect(updated?.id).toBe(c.id);
            expect(updated?.createdAt).toBe(c.createdAt);
        });

        it('persists the update', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'old' }));
            await manager.updateComment('ws1', 'k', c.id, { text: 'persisted' });
            const fresh = await manager.getComment('ws1', 'k', c.id);
            expect(fresh?.text).toBe('persisted');
        });
    });

    // ------------------------------------------------------------------
    // deleteComment
    // ------------------------------------------------------------------

    describe('deleteComment', () => {
        it('returns false when comment does not exist', async () => {
            const result = await manager.deleteComment('ws1', 'k', 'no-such');
            expect(result).toBe(false);
        });

        it('returns true and removes the comment', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            const deleted = await manager.deleteComment('ws1', 'k', c.id);
            expect(deleted).toBe(true);
            const remaining = await manager.getComments('ws1', 'k');
            expect(remaining).toHaveLength(0);
        });

        it('only removes the targeted comment', async () => {
            const c1 = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'keep' }));
            const c2 = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData({ text: 'delete' }));
            await manager.deleteComment('ws1', 'k', c2.id);
            const remaining = await manager.getComments('ws1', 'k');
            expect(remaining).toHaveLength(1);
            expect(remaining[0].id).toBe(c1.id);
        });
    });

    // ------------------------------------------------------------------
    // addReply
    // ------------------------------------------------------------------

    describe('addReply', () => {
        it('returns null when comment does not exist', async () => {
            const reply = await manager.addReply('ws1', 'k', 'no-such', {
                author: 'Alice',
                text: 'hi',
            });
            expect(reply).toBeNull();
        });

        it('creates a reply with UUID and timestamp', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            const reply = await manager.addReply('ws1', 'k', c.id, {
                author: 'Bob',
                text: 'looks good',
            });
            expect(reply).not.toBeNull();
            expect(reply!.id).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
            );
            expect(reply!.author).toBe('Bob');
            expect(reply!.text).toBe('looks good');
            expect(reply!.createdAt).toBeTruthy();
        });

        it('persists reply on the comment', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            await manager.addReply('ws1', 'k', c.id, { author: 'AI', text: 'auto', isAI: true });
            const fresh = await manager.getComment('ws1', 'k', c.id);
            expect(fresh?.replies).toHaveLength(1);
            expect(fresh?.replies![0].isAI).toBe(true);
        });

        it('advances comment updatedAt after reply', async () => {
            const c = await manager.exposedAddCommentCore('ws1', 'k', makeCommentData());
            await new Promise(r => setTimeout(r, 10));
            await manager.addReply('ws1', 'k', c.id, { author: 'X', text: 'y' });
            const fresh = await manager.getComment('ws1', 'k', c.id);
            expect(fresh?.updatedAt).not.toBe(c.updatedAt);
        });
    });
});
