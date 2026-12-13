/**
 * The process store folds a WAL left by an earlier run back into the database
 * when it opens, and says so when another connection keeps it from doing that.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { resetLogger, setLogger, type Logger } from '@plusplusoneplusplus/coc-core/logger';
import { initializeDatabase } from '../src/sqlite-schema';
import { SqliteProcessStore } from '../src/sqlite-process-store';

describe('SqliteProcessStore WAL checkpoint on open', () => {
    let tmpDir: string;
    let dbPath: string;
    let warnings: string[];
    let infos: string[];

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-wal-test-'));
        dbPath = path.join(tmpDir, 'processes.db');
        warnings = [];
        infos = [];
        const logger: Logger = {
            debug: () => {},
            info: (_category, message) => { infos.push(message); },
            warn: (_category, message) => { warnings.push(message); },
            error: () => {},
        };
        setLogger(logger);
    });

    afterEach(() => {
        resetLogger();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /** An open connection that has written a large WAL without checkpointing it. */
    function leftoverWal(): NativeDatabase {
        const earlier = new NativeDatabase(dbPath);
        initializeDatabase(earlier);
        earlier.pragma('wal_autocheckpoint = 0');
        const insert = earlier.prepare('INSERT INTO processes (id, workspace_id, status, start_time, result) VALUES (?, ?, ?, ?, ?)');
        for (let i = 0; i < 50; i++) insert.run(`p-${i}`, 'ws', 'completed', '2026-01-01', 'x'.repeat(8 * 1024));
        expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(400 * 1024);
        return earlier;
    }

    it('truncates a leftover WAL and keeps its rows', () => {
        const earlier = leftoverWal();
        const store = new SqliteProcessStore({ dbPath });
        try {
            expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
            expect(infos.some(message => message.startsWith('WAL checkpointed at startup'))).toBe(true);
            expect(warnings).toEqual([]);
            const count = earlier.prepare('SELECT COUNT(*) AS n FROM processes').get() as { n: number };
            expect(count.n).toBe(50);
        } finally {
            store.close();
            earlier.close();
        }
    });

    it('warns instead of waiting when another connection holds an old read transaction', () => {
        const earlier = leftoverWal();
        const reader = new NativeDatabase(dbPath);
        reader.exec('BEGIN');
        reader.prepare('SELECT COUNT(*) AS n FROM processes').get();
        earlier.prepare('UPDATE processes SET status = ? WHERE id = ?').run('failed', 'p-1');
        const store = new SqliteProcessStore({ dbPath });
        try {
            expect(warnings.some(message => message.includes('another connection'))).toBe(true);
            expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
        } finally {
            store.close();
            reader.exec('COMMIT');
            reader.close();
            earlier.close();
        }
    });

    it('leaves a fresh database with an empty WAL and no warning', () => {
        const store = new SqliteProcessStore({ dbPath });
        try {
            expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
            expect(warnings).toEqual([]);
        } finally {
            store.close();
        }
    });

    it('watchWal warns once while a reader pins the WAL and reports when it catches up', () => {
        const store = new SqliteProcessStore({ dbPath });
        const reader = new NativeDatabase(dbPath);
        try {
            reader.exec('BEGIN');
            reader.prepare('SELECT COUNT(*) AS n FROM processes').get();
            const db = store.getDatabase();
            db.prepare("INSERT INTO processes (id, workspace_id, status, start_time) VALUES ('w1', 'ws', 'running', '2026-01-01')").run();
            const pinned = store.watchWal()!;
            expect(pinned.checkpointed).toBeLessThan(pinned.log);
            store.watchWal();
            expect(warnings.filter(message => message.includes('not keeping up'))).toHaveLength(1);
            reader.exec('COMMIT');
            const caughtUp = store.watchWal()!;
            expect(caughtUp.checkpointed).toBe(caughtUp.log);
            expect(infos.some(message => message.includes('caught up'))).toBe(true);
        } finally {
            reader.close();
            store.close();
        }
    });

    it('watchWal warns when the writer itself is stuck inside a transaction', () => {
        const store = new SqliteProcessStore({ dbPath });
        const db = store.getDatabase();
        try {
            db.exec('BEGIN');
            db.prepare("INSERT INTO processes (id, workspace_id, status, start_time) VALUES ('w2', 'ws', 'running', '2026-01-01')").run();
            expect(store.watchWal()).toBeUndefined();
            expect(warnings.some(message => message.startsWith('WAL checkpoint failed'))).toBe(true);
        } finally {
            db.exec('ROLLBACK');
            store.close();
        }
    });
});
