/**
 * Replays coc-native's `queue_persistence/golden.json`, recorded from the
 * pre-port TypeScript `SqliteQueuePersistence`, through the current glue and
 * the Rust decisions: router calls, queue manager state and the rows left
 * in the database must match for every scenario.
 */

import { createRequire } from 'module';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import * as forge from '@plusplusoneplusplus/forge';
import { SqliteQueuePersistence } from '../../src/server/queue/sqlite-queue-persistence';

const fixtures = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/queue_persistence');
const require = createRequire(import.meta.url);
const { scenarios, run } = require(path.join(fixtures, 'scenarios.cjs')) as {
    scenarios: Array<{ name: string }>;
    run: (scenario: unknown, deps: unknown) => unknown;
};
const golden = require(path.join(fixtures, 'golden.json')) as { cases: Array<{ name: string; expected: unknown }> };

describe('SqliteQueuePersistence golden replay', () => {
    it('covers every scenario', () => {
        expect(golden.cases.map(c => c.name)).toEqual(scenarios.map(s => s.name));
    });

    for (const scenario of scenarios) {
        it(scenario.name, () => {
            const expected = golden.cases.find(c => c.name === scenario.name)!.expected;
            expect(run(scenario, { NativeDatabase, forge, SqliteQueuePersistence })).toEqual(expected);
        });
    }
});
