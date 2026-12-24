/**
 * The Rust switches stay with the server: agents, terminals and sandboxes it
 * starts inherit its environment, and must not see them.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'child_process';

import { isRustSwitch, takeOwnerSwitches } from '../../src/server/owner-switches';

const SWITCHES = {
    COC_STORE_OWNER_COMMENTS: 'server',
    COC_STORE_OWNER_SQLITE: 'node',
    COC_SERVICE_OWNER_COMMENT_SERVICE: 'server',
    COC_TURN_OWNER_CODEX: 'server',
    COC_CLI_OWNER: 'server',
    COC_SERVE_RUST_FRONT: '1',
    COC_DESKTOP_RUST_FRONT: '0',
    COC_SERVER_WITHOUT_NODE: '1',
};

/** The environment a child started like an agent (`{ ...process.env }`) or a terminal (inherited) sees. */
function childEnv(env?: NodeJS.ProcessEnv): Record<string, string> {
    const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], env ? { env } : {});
    return JSON.parse(String(out));
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('takeOwnerSwitches', () => {
    it('names only the Rust switches', () => {
        for (const name of Object.keys(SWITCHES)) {expect(isRustSwitch(name)).toBe(true);}
        for (const name of ['COC_FRONT_SECRET', 'COC_SERVER_BIN', 'COC_STORE_OWNERS', 'COC_SERVE_RUST_FRONTX', 'PATH']) {
            expect(isRustSwitch(name)).toBe(false);
        }
    });

    it('reads store and turn owners first, then removes every switch', () => {
        const env: NodeJS.ProcessEnv = { ...SWITCHES, PATH: '/bin' };
        const seen: NodeJS.ProcessEnv[] = [];
        const turns: NodeJS.ProcessEnv[] = [];
        const removed = takeOwnerSwitches(env, () => { seen.push({ ...env }); }, () => { turns.push({ ...env }); });
        expect(removed.sort()).toEqual(Object.keys(SWITCHES).sort());
        expect(seen).toHaveLength(1);
        expect(seen[0].COC_STORE_OWNER_COMMENTS).toBe('server');
        expect(turns).toHaveLength(1);
        expect(turns[0].COC_TURN_OWNER_CODEX).toBe('server');
        expect(env).toEqual({ PATH: '/bin' });
    });

    it('does not read store or turn owners when none is set', () => {
        const read = vi.fn();
        const readTurns = vi.fn();
        takeOwnerSwitches({ COC_SERVE_RUST_FRONT: '1' }, read, readTurns);
        expect(read).not.toHaveBeenCalled();
        expect(readTurns).not.toHaveBeenCalled();
    });

    it('leaves no switch in the environment of anything the server starts', () => {
        for (const [name, value] of Object.entries(SWITCHES)) {vi.stubEnv(name, value);}
        expect(Object.keys(childEnv()).filter(isRustSwitch).sort()).toEqual(Object.keys(SWITCHES).sort());

        takeOwnerSwitches(process.env, () => undefined, () => undefined);

        expect(Object.keys(childEnv()).filter(isRustSwitch)).toEqual([]);
        expect(Object.keys(childEnv({ ...process.env, CHAT_ONLY: '1' })).filter(isRustSwitch)).toEqual([]);
    });
});
