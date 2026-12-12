import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// The package stays a leaf: CoC's server and forge plug into it, never the
// other way round.
const ALLOWED = new Set(['@plusplusoneplusplus/coc-core', '@plusplusoneplusplus/coc-native']);

function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? sources(full) : entry.name.endsWith('.ts') ? [full] : [];
    });
}

describe('package boundary', () => {
    it('imports only coc-core and coc-native among workspace packages', () => {
        const offenders: string[] = [];
        for (const file of sources(path.join(__dirname, '..', 'src'))) {
            const text = fs.readFileSync(file, 'utf8');
            for (const match of text.matchAll(/from\s+'(@plusplusoneplusplus\/[^'/]+)/g)) {
                if (!ALLOWED.has(match[1])) offenders.push(`${path.basename(file)}: ${match[1]}`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('declares exactly those workspace dependencies', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
        const workspaceDeps = Object.keys(pkg.dependencies ?? {}).filter(name => name.startsWith('@plusplusoneplusplus/'));
        expect(workspaceDeps.sort()).toEqual([...ALLOWED].sort());
    });
});
