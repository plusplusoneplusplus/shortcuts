#!/usr/bin/env node
// Records forge's pre-port computeWorkspaceId for the cases in this file, with
// Node's POSIX and Windows `path.resolve`, as golden.json. Inputs are absolute
// paths (repo roots), so neither flavour depends on the working directory.
// Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const { computeWorkspaceId } = require(path.resolve(dist, 'workspace-id.js'));

const hostnames = [
    'devbox', 'DevBox.local', '  padded-host \n', '', '   ', null, undefined, '\u00a0nbsp\u3000', '\ufeffbom',
    '\u0085nel', 'host\u0000nul', 'ünïcödé-主机', '😀', 'ab', 'a',
];

const posixPaths = [
    '/', '//', '///', '/repo', '/repo/', '/repo//', '/home/me/src/repo', '/home//me/./src/../src/repo/',
    '/a/b/../../..', '/c', 'b/c'.replace(/^/, '/'), '/x\\', '/x\\y\\', '/with space/é/😀', '/./.', '/a/./b/.',
    '/trailing/dot/.', '/..', '/repo/\\\\', '//server/share', '/C:/repo', '/a\u0000b',
];

const win32Paths = [
    'C:\\', 'C:/', 'c:\\', 'C:\\repo', 'C:\\repo\\', 'C:\\repo\\\\', 'C:/Users/me/src/repo/', 'c:\\Users\\Me\\.\\src\\..\\repo',
    'D:\\a\\b\\..\\..\\..', 'C:\\a/b\\c//', '\\\\server\\share', '\\\\server\\share\\', '\\\\server\\share\\dir\\sub\\',
    '//server/share/dir/', '\\\\server\\share\\..\\x', 'C:\\with space\\é\\😀', 'C:\\RUNNER~1\\AppData\\Local\\Temp\\x',
    'Z:\\.\\', 'C:\\a\\.', 'C:\\a\\..', '\\\\?\\C:\\repo', '\\\\.\\C:\\repo\\',
];

function cases(flavour, paths) {
    const realResolve = path.resolve;
    path.resolve = path[flavour].resolve;
    try {
        const out = [];
        for (const rootPath of paths) {
            for (const hostname of hostnames) {
                out.push({ hostname: hostname === undefined ? '<undefined>' : hostname, rootPath, id: computeWorkspaceId(hostname, rootPath) });
            }
        }
        return out;
    } finally {
        path.resolve = realResolve;
    }
}

const golden = { posix: cases('posix', posixPaths), win32: cases('win32', win32Paths) };
fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${golden.posix.length} posix and ${golden.win32.length} win32 cases`);
