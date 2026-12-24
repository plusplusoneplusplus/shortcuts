import { describe, it, expect, beforeEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { NoteChatBindingStore } from '@plusplusoneplusplus/coc-native';

describe('NoteChatBindingStore', () => {
    let db: Database;
    let store: NoteChatBindingStore;

    beforeEach(() => {
        db = new Database(':memory:');
        initializeDatabase(db);
        store = new NoteChatBindingStore(db);
    });

    it('bindings are isolated per workspace', () => {
        store.bind('ws1', 'shared.md', 'task-1');
        store.bind('ws2', 'shared.md', 'task-2');
        expect(store.get('ws1', 'shared.md')!.taskId).toBe('task-1');
        expect(store.get('ws2', 'shared.md')!.taskId).toBe('task-2');
        store.unbind('ws1', 'shared.md');
        expect(store.get('ws2', 'shared.md')!.taskId).toBe('task-2');
    });
});
