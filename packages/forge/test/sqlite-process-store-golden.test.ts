/**
 * Replays coc-native's `rust/core/tests/fixtures/process_mapping` scenarios
 * through SqliteProcessStore and compares with golden.json, which the
 * pre-port TypeScript mapping recorded: the same domain objects (Dates
 * included), the same stored rows, the same key order.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '../src/sqlite-process-store';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtures = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'), 'rust', 'core', 'tests', 'fixtures', 'process_mapping');
const golden = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8')) as Record<string, unknown>;
const { run, tagger } = createRequire(__filename)(path.join(fixtures, 'scenarios.cjs')) as {
    tagger: (start: number) => (value: unknown) => unknown;
    run: (store: typeof SqliteProcessStore, dir: string) => Promise<Record<string, unknown>>;
};

describe('SqliteProcessStore golden replay (process_mapping)', () => {
    let dir: string;
    let actual: Record<string, unknown>;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-mapping-'));
        const tag = tagger(Date.now());
        const appends = golden.appends as { result: { allTurns: unknown[] } | null }[];
        let appendIndex = 0;
        class ReplayStore extends SqliteProcessStore {
            override async appendConversationTurn(...args: Parameters<SqliteProcessStore['appendConversationTurn']>) {
                const result = await super.appendConversationTurn(...args);
                const expected = appends[appendIndex++].result;
                if (expected) {
                    const { allTurns, ...returned } = expected;
                    expect(tag(result)).toEqual(returned);
                    expect(tag(await this.getConversationTurns(args[0]))).toEqual(allTurns);
                } else {
                    expect(result).toBeUndefined();
                }
                return result;
            }
        }
        actual = await run(ReplayStore, dir);
        expect(appendIndex).toBe(appends.length);
    });

    afterAll(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each(Object.keys(golden))('%s matches the pre-port store', (section) => {
        // Round-trip through JSON so absent and undefined fields compare alike.
        const result = JSON.parse(JSON.stringify(actual[section] ?? null));
        const expected = section === 'appends'
            ? (golden[section] as { result: Record<string, unknown> | null }[]).map(entry => {
                if (!entry.result) return entry;
                const { allTurns: _history, ...returned } = entry.result;
                return { ...entry, result: returned };
            })
            : golden[section];
        expect(result).toEqual(expected);
        // Same keys in the same order.
        expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
    });
});
