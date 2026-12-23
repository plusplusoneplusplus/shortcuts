/**
 * Replays coc-native's `rust/core/tests/fixtures/process_index` scenarios
 * through SqliteProcessStore and compares with golden.json, which the
 * pre-port TypeScript recorded: the same chat lists and reply previews, the
 * same pending messages and rewinds, the same key order.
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
const fixtures = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'), 'rust', 'core', 'tests', 'fixtures', 'process_index');
const golden = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8')) as Record<string, unknown>;
const { run } = createRequire(__filename)(path.join(fixtures, 'scenarios.cjs')) as {
    run: (store: typeof SqliteProcessStore, dir: string) => Promise<Record<string, unknown>>;
};

describe('SqliteProcessStore golden replay (process_index)', () => {
    let dir: string;
    let actual: Record<string, unknown>;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-index-'));
        actual = await run(SqliteProcessStore, dir);
    });

    afterAll(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each(Object.keys(golden))('%s matches the pre-port store', (section) => {
        // Round-trip through JSON so absent and undefined fields compare alike.
        const result = JSON.parse(JSON.stringify(actual[section] ?? null));
        expect(result).toEqual(golden[section]);
        // Same keys in the same order.
        expect(JSON.stringify(result)).toBe(JSON.stringify(golden[section]));
    });
});
