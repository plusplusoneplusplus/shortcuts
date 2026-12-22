/**
 * Replays the virtual-clock traces recorded from the pre-port forge
 * TypeScript connectors (test/fixtures/remote-connectors/golden.json) against
 * the Rust-backed SshConnector and DevTunnelConnector: same spawns and argv,
 * health URLs, kills, random draws, log lines, states and settlement order.
 */
import { createRequire } from 'module';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { resetLogger, setLogger } from '@plusplusoneplusplus/coc-core';
import { SshConnector as RealSshConnector, type SshConnectorOptions } from '../../src/server/servers/ssh-connector';
import { DevTunnelConnector } from '../../src/server/servers/devtunnel-connector';

const require = createRequire(import.meta.url);
const fixtures = path.join(__dirname, '..', 'fixtures', 'remote-connectors');
const { runAll, scenarioNames } = require(path.join(fixtures, 'scenarios.cjs')) as {
    runAll(impl: unknown, filter?: (name: string) => boolean): Promise<Record<string, unknown[]>>;
    scenarioNames(): string[];
};
const golden = require(path.join(fixtures, 'golden.json')) as Record<string, unknown[]>;

class SshConnector extends RealSshConnector {
    constructor(options: SshConnectorOptions = {}) {
        super({ ...options, requireForwardConfirmation: false });
    }
}

describe('remote connectors golden traces', () => {
    afterAll(() => resetLogger());

    it('covers every recorded scenario', () => {
        expect(scenarioNames().sort()).toEqual(Object.keys(golden).sort());
    });

    for (const name of Object.keys(golden)) {
        it(name, async () => {
            const actual = await runAll({ SshConnector, DevTunnelConnector, setLogger }, n => n === name);
            expect(actual[name]).toEqual(golden[name]);
        });
    }
});
