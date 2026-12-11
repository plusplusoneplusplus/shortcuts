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

const sharedDatabases = new Map<string, NativeDatabase>();

/**
 * One in-memory database per key (usually a test data dir), so a store
 * re-created for the same key, as after a server restart, sees earlier writes.
 */
export function sharedTestDatabase(key: string): NativeDatabase {
    let db = sharedDatabases.get(key);
    if (!db) sharedDatabases.set(key, db = createTestDatabase());
    return db;
}
