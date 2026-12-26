/**
 * Where the built dashboard (packages/coc-dashboard) assets live.
 *
 * In the monorepo the assets come straight from the dashboard package's dist/
 * (for both src/ and dist/ runs). The published coc package has no sibling
 * dashboard package and uses the copy at `spa/client/dist` next to this file
 * (`npm run build:copy-client`).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const bundledDir = path.join(__dirname, 'client', 'dist');
const workspaceDir = path.resolve(__dirname, '..', '..', '..', '..', 'coc-dashboard', 'dist');

export const DASHBOARD_DIST_DIR = fs.existsSync(path.join(workspaceDir, 'bundle.js')) ? workspaceDir : bundledDir;

const hashes = new Map<string, { mtimeMs: number; hash: string }>();

function hashOf(file: string): string {
    const known = hashes.get(file);
    try {
        const { mtimeMs } = fs.statSync(file);
        if (known?.mtimeMs === mtimeMs) {return known.hash;}
        const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
        hashes.set(file, { mtimeMs, hash });
        return hash;
    } catch {
        return known?.hash ?? crypto.createHash('sha256').digest('hex').slice(0, 16);
    }
}

/**
 * Identity of the dashboard code that is served right now: a hash of the
 * bundle's contents, as `web_pages.rs` in coc-native writes it into the page.
 * An open tab compares its own with the one `/api/health` reports to tell
 * whether it runs old code.
 */
export function getDashboardBuildId(dist = DASHBOARD_DIST_DIR): string {
    return crypto.createHash('sha256').update(hashOf(path.join(dist, 'bundle.css'))).update(hashOf(path.join(dist, 'bundle.js'))).digest('hex').slice(0, 16);
}
