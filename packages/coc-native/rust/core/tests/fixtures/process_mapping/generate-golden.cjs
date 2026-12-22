#!/usr/bin/env node
// Records what forge's pre-port SqliteProcessStore answered for scenarios.cjs,
// as golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./scenarios.cjs');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const { SqliteProcessStore } = require(path.resolve(dist, 'sqlite-process-store.js'));

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-mapping-'));
    try {
        const golden = await run(SqliteProcessStore, dir);
        fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });
