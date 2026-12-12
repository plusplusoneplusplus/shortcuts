/**
 * Dev runs only (`npm start`, `npm run dev:desktop`): on macOS the bold app
 * name in the menu bar comes from the running bundle's Info.plist, and
 * app.setName() can't change it, so `electron .` shows "Electron". This
 * renames the Electron.app in node_modules to CoC (CFBundleName and
 * CFBundleDisplayName) and re-signs it ad hoc so macOS still launches it.
 * Packaged builds already get "CoC" from electron-builder's productName.
 * No-op on Windows/Linux and when the bundle already says CoC.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const DEV_APP_NAME = 'CoC';

const escapeXml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Set CFBundleName and CFBundleDisplayName in an XML Info.plist to `name`,
 * adding either key when missing. Returns the new text (unchanged when both
 * already match).
 */
export function brandInfoPlist(text, name = DEV_APP_NAME) {
    let out = text;
    const value = escapeXml(name);
    for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
        const re = new RegExp(`(<key>${key}</key>\\s*<string>)([^<]*)(</string>)`);
        if (re.test(out)) {
            out = out.replace(re, (_m, open, _old, close) => `${open}${value}${close}`);
        } else {
            out = out.replace(/(<dict>)/, `$1\n\t<key>${key}</key>\n\t<string>${value}</string>`);
        }
    }
    return out;
}

/** Info.plist of the Electron.app that `electron .` launches. */
export function electronInfoPlistPath(electronBinary) {
    // .../Electron.app/Contents/MacOS/Electron -> .../Electron.app/Contents/Info.plist
    return path.join(path.dirname(path.dirname(electronBinary)), 'Info.plist');
}

function main() {
    if (process.platform !== 'darwin') return;
    const require = createRequire(import.meta.url);
    let binary;
    try { binary = require('electron'); } catch { return; }
    if (typeof binary !== 'string') return;
    const plist = electronInfoPlistPath(binary);
    if (!fs.existsSync(plist)) return;
    const before = fs.readFileSync(plist, 'utf8');
    const after = brandInfoPlist(before);
    if (after === before) return;
    fs.writeFileSync(plist, after);
    const appDir = path.dirname(path.dirname(plist));
    try {
        // Info.plist is sealed into the bundle signature; re-sign ad hoc.
        execFileSync('codesign', ['--force', '--deep', '--sign', '-', appDir], { stdio: 'ignore' });
    } catch {
        console.warn('[brand-dev-electron] codesign failed; restore with `npm rebuild electron` if Electron won\'t start.');
    }
    console.log(`[brand-dev-electron] dev Electron.app now shows "${DEV_APP_NAME}" in the macOS menu bar.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
