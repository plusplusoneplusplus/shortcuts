const { buildSync } = require('esbuild');
const path = require('node:path');

const code = buildSync({
    entryPoints: [path.join(__dirname, '../../../coc/test/helpers/page-sockets.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
}).outputFiles[0].text;
new Function('require', 'module', 'exports', code)(require, module, module.exports);
