/**
 * An empty, initialized in-memory process database for test doubles that
 * implement `ProcessStore.getDatabase()`.
 */

import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';

export function createTestDatabase(): NativeDatabase {
    const db = new NativeDatabase(':memory:');
    initializeDatabase(db);
    return db;
}
