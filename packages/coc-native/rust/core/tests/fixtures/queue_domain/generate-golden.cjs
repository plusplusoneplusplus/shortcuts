#!/usr/bin/env node
// Records what forge's pre-port queue and task-group stores answered for the
// scenarios in scenarios.cjs, as golden.json. Run with the pre-port builds:
//   node generate-golden.cjs <path to packages/forge/dist> <path to packages/coc-native>
'use strict';
const fs = require('fs');
const path = require('path');
const { runScenarios } = require('./scenarios.cjs');

const [forgeDist, nativeDir] = process.argv.slice(2);
if (!forgeDist || !nativeDir) throw new Error('usage: generate-golden.cjs <forge dist> <coc-native dir>');
const { NativeDatabase } = require(path.resolve(nativeDir));
const { initializeDatabase } = require(path.resolve(forgeDist, 'sqlite-schema.js'));
const { SqliteQueueStore } = require(path.resolve(forgeDist, 'sqlite-queue-store.js'));
const { SqliteTaskGroupStore } = require(path.resolve(forgeDist, 'task-group-store.js'));

const golden = runScenarios(() => {
    const db = new NativeDatabase(':memory:');
    initializeDatabase(db);
    return { db, queue: new SqliteQueueStore(db), groups: new SqliteTaskGroupStore(db), close: () => db.close() };
});
fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${golden.length} scenarios, ${golden.reduce((n, s) => n + s.ops.length, 0)} ops`);
