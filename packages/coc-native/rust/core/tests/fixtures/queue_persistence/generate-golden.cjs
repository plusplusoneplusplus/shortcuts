#!/usr/bin/env node
/**
 * Records golden.json from the PRE-PORT TypeScript queue persistence
 * (`packages/coc/dist/server/queue/sqlite-queue-persistence.js` built from
 * the commit before the port). Usage, from the repo root, with coc, forge
 * and coc-native built at that commit:
 *   node packages/coc-native/rust/core/tests/fixtures/queue_persistence/generate-golden.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../../../../../..');
const req = mod => require(path.join(root, mod));
const { NativeDatabase } = req('packages/coc-native');
const forge = req('packages/forge');
const { SqliteQueuePersistence } = req('packages/coc/dist/server/queue/sqlite-queue-persistence.js');
const { scenarios, run, NOW } = require('./scenarios.cjs');

const cases = scenarios.map(scenario => ({
    name: scenario.name,
    scenario,
    expected: run(scenario, { NativeDatabase, forge, SqliteQueuePersistence }),
}));
fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify({ now: NOW, cases }, null, 2)}\n`);
console.log(`wrote ${cases.length} cases`);
