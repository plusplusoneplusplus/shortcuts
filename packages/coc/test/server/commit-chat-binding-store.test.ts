import { describe, it, expect, beforeEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { CommitChatBindingStore } from '@plusplusoneplusplus/coc-native';

describe('CommitChatBindingStore', () => {
    let db: Database;
    let store: CommitChatBindingStore;

    beforeEach(() => {
        db = new Database(':memory:');
        initializeDatabase(db);
        store = new CommitChatBindingStore(db);
    });

    it('bind + get round-trip', () => {
        store.bind('ws1', 'abc123', 'task-1');
        const binding = store.get('ws1', 'abc123');
        expect(binding).toBeDefined();
        expect(binding!.taskId).toBe('task-1');
        expect(new Date(binding!.createdAt).toISOString()).toBe(binding!.createdAt);
    });

    it('rebind moves binding from old to new hash', () => {
        store.bind('ws1', 'oldHash', 'task-1');
        const original = store.get('ws1', 'oldHash')!;
        const result = store.rebind('ws1', 'oldHash', 'newHash');
        expect(result).toBe(true);
        expect(store.get('ws1', 'oldHash')).toBeUndefined();
        const moved = store.get('ws1', 'newHash')!;
        expect(moved.taskId).toBe(original.taskId);
        expect(moved.createdAt).toBe(original.createdAt);
    });

    it('rebind is no-op when old hash missing', () => {
        store.bind('ws1', 'existingHash', 'task-1');
        const result = store.rebind('ws1', 'missingHash', 'newHash');
        expect(result).toBe(false);
        expect(store.get('ws1', 'existingHash')!.taskId).toBe('task-1');
        expect(store.get('ws1', 'newHash')).toBeUndefined();
    });

    it('rebind keeps the binding at the new hash when there is nothing to move', () => {
        store.bind('ws1', 'newHash', 'task-1');
        expect(store.rebind('ws1', 'missingHash', 'newHash')).toBe(false);
        expect(store.rebind('ws1', 'newHash', 'newHash')).toBe(true);
        expect(store.get('ws1', 'newHash')!.taskId).toBe('task-1');
    });

    it('rebind overwrites if newHash already bound', () => {
        store.bind('ws1', 'oldHash', 'task-old');
        const originalBinding = store.get('ws1', 'oldHash')!;
        store.bind('ws1', 'newHash', 'task-new');
        const result = store.rebind('ws1', 'oldHash', 'newHash');
        expect(result).toBe(true);
        const binding = store.get('ws1', 'newHash')!;
        expect(binding.taskId).toBe('task-old');
        expect(binding.createdAt).toBe(originalBinding.createdAt);
        expect(store.get('ws1', 'oldHash')).toBeUndefined();
    });
});
