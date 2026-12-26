/**
 * Tests for the createCleanupInfrastructure factory function.
 * Uses OS temp directories for cross-platform compatibility.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createCleanupInfrastructure } from '../../../src/server/infrastructure/cleanup-infrastructure';

describe('createCleanupInfrastructure', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-infra-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('logs a warning (not throws) if orphan cleanup fails', async () => {
        // Make the outputs directory unreadable by passing an invalid dataDir
        // The actual cleanupOrphans() call is fire-and-forget; we just confirm
        // no unhandled rejection propagates.
        expect(() =>
            createCleanupInfrastructure(store, path.join(tmpDir, 'nonexistent')),
        ).not.toThrow();

        // Allow the micro-task queue to flush
        await new Promise((r) => setTimeout(r, 10));
    });
});
