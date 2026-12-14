// Generates golden.json from the TypeScript ACP connection this Rust port
// replaced (packages/coc-agent-sdk/src/acp/acp-connection.ts at b7309083):
//   git worktree add <tmp> b7309083 && npm run build -w packages/coc-agent-sdk there, then
//   node generate-golden.cjs golden.json <tmp>/packages/coc-agent-sdk/dist/acp/acp-connection.js
// Every scenarios.json entry runs against a real child (fake-agent.cjs).
// rust/core/tests/acp.rs replays the goldens against the native connection
// and packages/coc-native/test/acp-parity.test.ts through the wrapper.
// Run on Linux: `platforms: ['unix']` scenarios need POSIX signals.
'use strict';
const fs = require('fs');
const path = require('path');
const { replay, scenarios } = require('./replay.cjs');

(async () => {
    const impl = require(path.resolve(process.argv[3]));
    const golden = {};
    for (const [name, scenario] of Object.entries(scenarios())) {
        golden[name] = await replay(impl, name, scenario);
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(golden, null, 2) + '\n');
})().catch(err => { console.error(err); process.exit(1); });
