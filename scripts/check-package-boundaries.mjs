#!/usr/bin/env node
// Package boundary guard.
//
// Scans every workspace package under packages/ and reports imports that cross
// a package boundary the wrong way:
//
//   dist-or-src           `@plusplusoneplusplus/<pkg>/dist/...` or `/src/...`
//   unexported-subpath    a subpath the target package does not list in `exports`
//   relative-cross-package a relative path that leaves its own package
//   spa-imports-server    dashboard source (coc-dashboard/src) reaching outside src/
//   spa-node-package      dashboard client code importing a Node-side package
//   native-imports-package coc-native source importing a package built after it
//   cross-package-reexport a library package re-exporting another package's API
//
// Violations that already exist are recorded in
// scripts/package-boundaries-baseline.json. The check fails only when a
// violation is not covered by the baseline, so the count can shrink but never
// grow. Run with `--update` to rewrite the baseline after removing violations.

import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCOPE = '@plusplusoneplusplus/';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'coverage', 'target', '.git', '.turbo', '.vite']);
const SOURCE_EXT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const BUILD_OUTPUT = /^(?:dist|src|out|lib|build)(?:\/|$)/;

// Applications may re-export what they consume; libraries must not.
const APP_PACKAGES = new Set(['coc', 'coc-dashboard', 'coc-desktop']);

// Built before every other workspace package, so an import of one, types
// included, compiles only where an old build of it is still around.
const NATIVE_SOURCE_DIR = 'packages/coc-native/src/';

// Dashboard client code may depend only on these packages.
const SPA_CLIENT_DIR = 'packages/coc-dashboard/src/';
const SPA_ALLOWED_PACKAGES = new Set(['coc-api', 'coc-shared', 'tiptap-kit', 'tiptap-react', 'tiptap-embeds', 'monaco-kit']);
// Browser-safe entry points of otherwise Node-side packages.
const SPA_ALLOWED_SPECIFIERS = new Set();

/** Remove comments while keeping string and template contents intact. */
export function stripComments(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    while (i < n) {
        const c = src[i];
        const next = src[i + 1];
        if (c === '/' && next === '/') {
            while (i < n && src[i] !== '\n') { i++; }
            continue;
        }
        if (c === '/' && next === '*') {
            const end = src.indexOf('*/', i + 2);
            const stop = end === -1 ? n : end + 2;
            out += src.slice(i, stop).replace(/[^\n]/g, ' ');
            i = stop;
            continue;
        }
        if (c === '\'' || c === '"' || c === '`') {
            let j = i + 1;
            while (j < n && src[j] !== c) {
                if (src[j] === '\\') { j++; }
                else if (c !== '`' && src[j] === '\n') { break; }
                j++;
            }
            out += src.slice(i, j + 1);
            i = j + 1;
            continue;
        }
        out += c;
        i++;
    }
    return out;
}

const IMPORT_PATTERNS = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
    /\b(?:import|require|require\.resolve|vi\.mock|vi\.doMock|vi\.importActual|jest\.mock)\s*\(\s*(['"])([^'"]+)\1/g,
];

const REEXPORT_PATTERN = /\bexport\s[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g;

/** Return the module specifiers a source file re-exports with `export ... from`. */
export function extractReexports(src) {
    const code = stripComments(src);
    const found = [];
    REEXPORT_PATTERN.lastIndex = 0;
    let m;
    while ((m = REEXPORT_PATTERN.exec(code)) !== null) { found.push(m[2]); }
    return found;
}

/** Return the module specifiers a source file imports. */
export function extractSpecifiers(src) {
    const code = stripComments(src);
    const found = [];
    for (const re of IMPORT_PATTERNS) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(code)) !== null) { found.push(m[2]); }
    }
    return found;
}

function submodulePaths(repoRoot) {
    const file = join(repoRoot, '.gitmodules');
    if (!existsSync(file)) { return new Set(); }
    const paths = [...readFileSync(file, 'utf8').matchAll(/^\s*path\s*=\s*(.+)$/gm)].map((m) => m[1].trim());
    return new Set(paths);
}

/** Load workspace packages: dir name -> { name, dir, exports }. */
export function loadPackages(repoRoot) {
    const root = join(repoRoot, 'packages');
    const skip = submodulePaths(repoRoot);
    const pkgs = new Map();
    for (const dir of readdirSync(root)) {
        const pj = join(root, dir, 'package.json');
        if (!existsSync(pj)) { continue; }
        const json = JSON.parse(readFileSync(pj, 'utf8'));
        pkgs.set(json.name, {
            name: json.name,
            dir: join(root, dir),
            relDir: `packages/${dir}`,
            exports: json.exports ?? null,
            scan: !skip.has(`packages/${dir}`),
        });
    }
    return pkgs;
}

function exportKeys(exportsField) {
    if (exportsField === null) { return null; }
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) { return ['.']; }
    const keys = Object.keys(exportsField);
    return keys.some((k) => k.startsWith('.')) ? keys : ['.'];
}

/** Whether `subpath` ('.' or './x') is reachable through the package's exports. */
export function isExported(exportsField, subpath) {
    if (subpath === './package.json') { return true; }
    const keys = exportKeys(exportsField);
    if (keys === null) { return subpath === '.'; }
    return keys.some((key) => {
        const star = key.indexOf('*');
        if (star === -1) { return key === subpath || (key.endsWith('/') && subpath.startsWith(key)); }
        const head = key.slice(0, star);
        const tail = key.slice(star + 1);
        return subpath.length >= head.length + tail.length && subpath.startsWith(head) && subpath.endsWith(tail);
    });
}

function* walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) { yield* walk(join(dir, entry.name)); }
        } else if (SOURCE_EXT.test(entry.name) && !entry.name.endsWith('.d.ts')) {
            yield join(dir, entry.name);
        }
    }
}

function toPosix(p) { return p.split(sep).join('/'); }

function packageOf(pkgs, absPath) {
    for (const pkg of pkgs.values()) {
        if (absPath === pkg.dir || absPath.startsWith(pkg.dir + sep)) { return pkg; }
    }
    return undefined;
}

/** Classify one import. Returns a rule id or null. */
export function classify({ pkgs, repoRoot, file, filePkg, specifier }) {
    const relFile = toPosix(relative(repoRoot, file));
    const inSpaClient = relFile.startsWith(SPA_CLIENT_DIR);

    if (specifier.startsWith(SCOPE)) {
        const rest = specifier.slice(SCOPE.length);
        const slash = rest.indexOf('/');
        const shortName = slash === -1 ? rest : rest.slice(0, slash);
        const target = pkgs.get(SCOPE + shortName);
        if (!target) { return null; }
        if (relFile.startsWith(NATIVE_SOURCE_DIR) && target !== filePkg) { return 'native-imports-package'; }
        const sub = slash === -1 ? '' : rest.slice(slash + 1);
        if (inSpaClient && !SPA_ALLOWED_PACKAGES.has(shortName) && !SPA_ALLOWED_SPECIFIERS.has(specifier)) { return 'spa-node-package'; }
        if (BUILD_OUTPUT.test(sub)) { return 'dist-or-src'; }
        if (!isExported(target.exports, sub ? `./${sub}` : '.')) { return 'unexported-subpath'; }
        return null;
    }

    if (specifier.startsWith('.')) {
        const abs = resolve(dirname(file), specifier);
        const targetPkg = packageOf(pkgs, abs);
        if (targetPkg && targetPkg !== filePkg) { return 'relative-cross-package'; }
        if (inSpaClient) {
            const relTarget = toPosix(relative(repoRoot, abs));
            if (!relTarget.startsWith(SPA_CLIENT_DIR)) { return 'spa-imports-server'; }
        }
    }
    return null;
}

function isOtherPackage(pkgs, filePkg, specifier) {
    if (!specifier.startsWith(SCOPE)) { return false; }
    const shortName = specifier.slice(SCOPE.length).split('/')[0];
    const target = pkgs.get(SCOPE + shortName);
    return target !== undefined && target !== filePkg;
}

/** Scan the repo and return a map of violation key -> count. */
export function scan(repoRoot) {
    const pkgs = loadPackages(repoRoot);
    const counts = new Map();
    for (const pkg of pkgs.values()) {
        if (!pkg.scan) { continue; }
        for (const file of walk(pkg.dir)) {
            const src = readFileSync(file, 'utf8');
            const add = (rule, specifier) => {
                const key = `${rule} ${toPosix(relative(repoRoot, file))} -> ${specifier}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            };
            for (const specifier of extractSpecifiers(src)) {
                const rule = classify({ pkgs, repoRoot, file, filePkg: pkg, specifier });
                if (rule) { add(rule, specifier); }
            }
            const isLibrary = !APP_PACKAGES.has(pkg.name.slice(SCOPE.length));
            for (const specifier of isLibrary ? extractReexports(src) : []) {
                if (isOtherPackage(pkgs, pkg, specifier)) { add('cross-package-reexport', specifier); }
            }
        }
    }
    return counts;
}

/** Compare current counts to the baseline. */
export function compare(current, baseline) {
    const added = [];
    const removed = [];
    for (const [key, count] of current) {
        const allowed = baseline[key] ?? 0;
        if (count > allowed) { added.push(`${key}${count - allowed > 1 ? ` (x${count - allowed})` : ''}`); }
    }
    for (const [key, count] of Object.entries(baseline)) {
        if ((current.get(key) ?? 0) < count) { removed.push(key); }
    }
    return { added: added.sort(), removed: removed.sort() };
}

export function baselineObject(current) {
    const violations = {};
    for (const key of [...current.keys()].sort()) { violations[key] = current.get(key); }
    return { description: 'Existing package boundary violations. Shrink only; see scripts/check-package-boundaries.mjs.', violations };
}

function main() {
    const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
    const baselinePath = join(repoRoot, 'scripts', 'package-boundaries-baseline.json');
    const current = scan(repoRoot);

    if (process.argv.includes('--update')) {
        writeFileSync(baselinePath, JSON.stringify(baselineObject(current), null, 2) + '\n');
        const total = [...current.values()].reduce((a, b) => a + b, 0);
        console.log(`Wrote ${current.size} entries (${total} imports) to ${toPosix(relative(repoRoot, baselinePath))}.`);
        return;
    }

    const baseline = existsSync(baselinePath) && statSync(baselinePath).isFile()
        ? JSON.parse(readFileSync(baselinePath, 'utf8')).violations ?? {}
        : {};
    const { added, removed } = compare(current, baseline);

    if (removed.length > 0) {
        console.log(`${removed.length} baseline entr${removed.length === 1 ? 'y is' : 'ies are'} fixed. Run \`npm run lint:boundaries -- --update\` to shrink the baseline.`);
    }
    if (added.length > 0) {
        console.error('New package boundary violations:');
        for (const line of added) { console.error(`  ${line}`); }
        console.error('\nImport through the target package\'s public entry point (its package.json "exports"),');
        console.error('or move the shared code into a package both sides may depend on.');
        process.exitCode = 1;
        return;
    }
    console.log('Package boundaries OK.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
