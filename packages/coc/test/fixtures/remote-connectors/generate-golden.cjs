'use strict';
/**
 * Records golden.json from the PRE-PORT forge TypeScript connectors. The Dev
 * Tunnel scenarios have since been recorded from the Rust core (it retries
 * failed tunnels); keep those entries when running this.
 * Recorded on e6c16d9940, the last commit with packages/forge/src/connectors.
 * Run from the repo root on such a commit,
 * after building coc-shared, coc-core, coc-native and forge:
 *   node packages/coc/test/fixtures/remote-connectors/generate-golden.cjs [path-to-forge-dist-connectors]
 */
const fs = require('fs');
const path = require('path');
const { runAll } = require('./scenarios.cjs');

async function main() {
    const root = path.resolve(__dirname, '../../../../..');
    const modulePath = path.resolve(process.argv[2] ?? path.join(root, 'packages/forge/dist/connectors/index.js'));
    const impl = require(modulePath);
    const { setLogger } = require(path.join(root, 'packages/coc-core/dist/index.js'));
    const golden = await runAll({ SshConnector: impl.SshConnector, DevTunnelConnector: impl.DevTunnelConnector, setLogger });
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden, null, 1)}\n`);
    console.log(`wrote ${Object.keys(golden).length} scenarios`);
}

main().catch(error => { console.error(error); process.exit(1); });
