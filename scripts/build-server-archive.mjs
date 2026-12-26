/**
 * Build the server archive: CoC for a computer without Node, in one folder.
 *
 *   coc-server-<version>-<triple>/
 *     coc[.exe]              coc-server, which is the whole `coc` command
 *     coc-symbols-lsp[.exe]  the C and C++ symbol index
 *     coc.service            a systemd unit that runs it, to fill in (Linux)
 *     node_modules/          files coc-server reads where the packages have them:
 *                            the dashboard, CoC's skills, the native Copilot,
 *                            Claude and Codex programs, and the Copilot SDK for
 *                            canvas extensions, which run on the user's own Node
 *
 * There is no `coc/dist/index.js` in it, which is how coc-server knows to serve
 * without Node (`cli.rs`, `is_without_script`). Building it needs Node, coc
 * built (`npm run build -w packages/coc`) and the native binaries of `<triple>`
 * staged (`stage-native-binaries.mjs`), on a computer of that kind: npm installs
 * the agents' programs for the computer it runs on.
 *
 * Usage: node scripts/build-server-archive.mjs <triple> <out folder>
 * Prints the archive's path. A missing file fails the build.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = '@plusplusoneplusplus';

/** The version `coc/dist` was built as. */
export function builtVersion(root) {
    const file = path.join(root, 'packages/coc/dist/server/core/build-info.js');
    const version = /^exports\.BUILD_VERSION = "([^"]+)"/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
    if (!version) {throw new Error(`${file} has no version`);}
    return version;
}

/** The installed package `name`, where npm put it for coc. */
function installed(root, name) {
    const places = ['packages/coc/node_modules', 'node_modules', 'node_modules/@openai/codex/node_modules'];
    const found = places.map(place => path.join(root, place, name)).find(place => fs.existsSync(path.join(place, 'package.json')));
    if (!found) {throw new Error(`${name} is not installed`);}
    return found;
}

/** The package `name` and what it depends on, but for what its own folder already holds. */
function withDependencies(root, name, found = new Map()) {
    const folder = installed(root, name);
    found.set(name, folder);
    const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    for (const needed of Object.keys(dependencies)) {
        if (!found.has(needed) && !fs.existsSync(path.join(folder, 'node_modules', needed))) {withDependencies(root, needed, found);}
    }
    return found;
}

/** What goes into the archive: `[from, to]`, `to` inside the archive's folder. */
export function archiveFiles(root, triple) {
    const [os, arch] = triple.split('-');
    const exe = os === 'win32' ? '.exe' : '';
    const native = name => path.join(root, 'packages/coc-native/prebuilt', triple, `${name}.${triple}${exe}`);
    const coc = path.join(root, 'packages/coc/dist/server');
    const to = `node_modules/${SCOPE}/coc/dist/server`;
    const agents = [`@github/copilot-sdk-${os}-${arch}`, `@anthropic-ai/claude-agent-sdk-${os}-${arch}`, `@openai/codex-${os}-${arch}`];
    return [
        [native('coc-server'), `coc${exe}`],
        [native('coc-symbols-lsp'), `coc-symbols-lsp${exe}`],
        [path.join(root, 'LICENSE'), 'LICENSE'],
        ...(os === 'linux' ? [[path.join(root, 'scripts/coc-server.service'), 'coc.service']] : []),
        [path.join(coc, 'core/build-info.js'), `${to}/core/build-info.js`],
        [path.join(coc, 'spa/client/dist'), `${to}/spa/client/dist`],
        ...['coc-sdk-resolver.mjs', 'tool-script-adapter.mjs'].map(name => [path.join(coc, 'canvas-extensions', name), `${to}/canvas-extensions/${name}`]),
        ...[...withDependencies(root, '@github/copilot-sdk')].map(([name, from]) => [from, `node_modules/${name}`]),
        [path.join(root, 'packages/forge/resources'), `node_modules/${SCOPE}/forge/resources`],
        ...agents.map(name => [installed(root, name), `node_modules/${name}`]),
        // Names Codex's version.
        [path.join(installed(root, '@openai/codex'), 'package.json'), 'node_modules/@openai/codex/package.json'],
    ];
}

/**
 * Whether the archive goes without `file`, a path in its folder: source maps,
 * Codex's own voice chat (CoC has none with it), Copilot's search programs for
 * other systems, and the sources of the SDK's libraries.
 */
function isLeftOut(file, triple) {
    const system = triple.split('-').slice(0, 2).join('-');
    const search = /^node_modules\/@github\/copilot-sdk-[^/]+\/(?:rip|t)grep\/bin\/([^/]+)$/.exec(file);
    return file.endsWith('.map')
        || /^node_modules\/@openai\/codex-[^/]+\/vendor\/[^/]+\/codex-resources\/voice$/.test(file)
        || (search !== null && search[1] !== system)
        || /^node_modules\/(?:koffi\/(?:doc|src|vendor)|zod\/src)$/.test(file);
}

export function buildServerArchive(triple, out, root = repoRoot) {
    const name = `coc-server-${builtVersion(root)}-${triple}`;
    const folder = path.join(out, name);
    fs.rmSync(folder, { recursive: true, force: true });
    for (const [from, to] of archiveFiles(root, triple)) {
        const filter = file => !isLeftOut(path.join(to, path.relative(from, file)).replaceAll('\\', '/'), triple);
        fs.cpSync(from, path.join(folder, to), { recursive: true, filter });
    }
    for (const program of ['coc', 'coc-symbols-lsp']) {
        const file = path.join(folder, program);
        if (fs.existsSync(file)) {fs.chmodSync(file, 0o755);}
    }
    // One format for every system, which Windows' own tar reads too.
    const archive = `${name}.tar.gz`;
    execFileSync('tar', ['-czf', archive, name], { cwd: out, stdio: 'inherit' });
    fs.rmSync(folder, { recursive: true });
    return path.join(out, archive);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [triple, out] = process.argv.slice(2);
    if (!triple || !out) {
        console.error('usage: build-server-archive.mjs <triple> <out folder>');
        process.exit(2);
    }
    fs.mkdirSync(out, { recursive: true });
    console.log(buildServerArchive(triple, path.resolve(out)));
}
