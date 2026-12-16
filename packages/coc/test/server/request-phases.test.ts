import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { chargeStall, endPhases, installRequestPhases, measurePhases, phaseSummary, runWithPhases } from '../../src/server/logging/request-phases';

describe('request phases', () => {
    installRequestPhases();

    it('charges native SQLite and sync fs calls to the request that made them', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phases-'));
        const db = new NativeDatabase(path.join(dir, 'p.db'));
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        const file = path.join(dir, 'f.txt');
        fs.writeFileSync(file, 'x');

        const { result, phases } = await measurePhases(async () => {
            await new Promise(resolve => setTimeout(resolve, 1));
            // After an await: still this request's.
            db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
            const rows = db.prepare('SELECT * FROM t').all();
            fs.readFileSync(file, 'utf8');
            return rows.length;
        });
        expect(result).toBe(1);
        expect(phases.sqliteCalls).toBeGreaterThanOrEqual(2);
        expect([...phases.ops.keys()]).toEqual(expect.arrayContaining(['sql:SELECT * FROM t', 'sql:INSERT INTO t (v) VALUES (?)']));
        expect(phases.fsSyncCalls).toBe(1);
        expect([...phases.fsOps.keys()]).toEqual(['readFileSync']);

        // Work outside any request is charged to nobody.
        const outside = runWithPhases(p => p);
        endPhases(outside);
        db.prepare('SELECT 1').get();
        expect(outside.sqliteCalls).toBe(0);
        db.close();
        // Windows can hold the DB files a moment after close.
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
    });

    it('charges stalls to requests in flight and splits the summary', async () => {
        let inFlight: ReturnType<typeof runWithPhases<Promise<void>>> | undefined;
        let release: () => void = () => undefined;
        const { phases } = await measurePhases(() => {
            inFlight = new Promise<void>(resolve => { release = resolve; });
            chargeStall(300);
            release();
            return inFlight;
        });
        chargeStall(500); // after it ended: not charged
        expect(phases.stalledMs).toBe(300);
        const summary = phaseSummary({ ...phases, sqliteMs: 100 }, 1000);
        expect(summary).toMatchObject({ sqliteMs: 100, waitedOnStallsMs: 200, otherMs: 700 });
    });

    it('keeps fs.realpathSync.native callable after timing realpathSync', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phases-'));
        expect(typeof fs.realpathSync.native).toBe('function');
        // Windows: native expands 8.3 short names (RUNNER~1) that the JS realpath keeps.
        expect(fs.realpathSync.native(dir).toLowerCase()).toBe(fs.realpathSync.native(fs.realpathSync(dir)).toLowerCase());
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
