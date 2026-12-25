import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RALPH_DEFAULT_MAX_ITERATIONS } from '../../../src/server/preferences-handler';
import { resolveRalphAdditionalIterations } from '../../../src/server/ralph/ralph-options';

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('resolveRalphAdditionalIterations', () => {
    it('uses explicit values before preferences', () => {
        const dataDir = makeTempDataDir();
        writeRepoPreferences(dataDir, 'ws-pref', { maxRalphIterations: 9 });

        expect(resolveRalphAdditionalIterations(4, dataDir, 'ws-pref')).toBe(4);
    });

    it('uses per-repo preferences when explicit value is omitted', () => {
        const dataDir = makeTempDataDir();
        writeRepoPreferences(dataDir, 'ws-pref', { maxRalphIterations: 9 });

        expect(resolveRalphAdditionalIterations(undefined, dataDir, 'ws-pref')).toBe(9);
    });

    it('falls back to the default when preferences are unavailable', () => {
        expect(resolveRalphAdditionalIterations(undefined, undefined, 'ws-pref')).toBe(RALPH_DEFAULT_MAX_ITERATIONS);

        const dataDir = makeTempDataDir();
        expect(resolveRalphAdditionalIterations(undefined, dataDir, 'ws-missing')).toBe(RALPH_DEFAULT_MAX_ITERATIONS);
    });
});

function makeTempDataDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-options-'));
    tempDirs.push(dir);
    return dir;
}

function writeRepoPreferences(
    dataDir: string,
    workspaceId: string,
    prefs: Record<string, unknown>,
): void {
    const repoDir = path.join(dataDir, 'repos', workspaceId);
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'preferences.json'), JSON.stringify(prefs), 'utf-8');
}
