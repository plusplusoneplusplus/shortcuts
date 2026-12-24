/**
 * N-API boundary tests for the remote servers.
 *
 * `rust/core/tests/remote_servers.rs` pins the Rust core against the
 * TypeScript it replaced. This checks the crossing as coc sees it: `undefined`
 * results, error messages, 64-bit fields and the saved records.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import * as servers from '../src/remote-servers';
import { NativeDatabase } from '../src/sqlite';

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Outcome { ok?: any; error?: string }
const golden: { ops: Array<{ op: any; outcome: Outcome }>; saved: any[]; runtimes: any[] } =
    JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'remote_servers', 'golden.json'), 'utf8'));

function expectOutcome(outcome: Outcome, run: () => unknown): void {
    if (outcome.error !== undefined) {
        expect(run).toThrow(expect.objectContaining({ message: outcome.error }));
    } else {
        expect(run() ?? null).toEqual(outcome.ok);
    }
}

/** `sandboxBlockers` was recorded before the operation also gave the words of the refusal. */
function run(op: any): unknown {
    return op.op === 'sandboxBlockers'
        ? servers.runRemoteServerOp<any>({ op: 'sandboxDeleteRefusal', closeCheck: op.closeCheck })?.blockers
        : servers.runRemoteServerOp(op);
}

describe('remote servers replay the pre-port golden', () => {
    it.each([...new Set(golden.ops.map(({ op }) => op.op))])('%s', name => {
        for (const { op, outcome } of golden.ops.filter(({ op }) => op.op === name)) {
            expectOutcome(outcome, () => run(op));
        }
    });

    it('through the addressing wrappers', () => {
        for (const { op, outcome } of golden.ops) {
            if (op.op === 'buildCloneKey') expect(servers.buildRemoteCloneKey(op.serverId, op.workspaceId)).toBe(outcome.ok);
            if (op.op === 'parseCloneKey') expect(servers.parseRemoteCloneKey(op.value)).toEqual(outcome.ok);
            if (op.op === 'chatLink') {
                const link = op.ralph ? servers.buildRalphSessionOpenLink : servers.buildChatOpenLink;
                expect(link(op.workspaceId, op.id)).toBe(outcome.ok);
            }
        }
        expect(servers.parseRemoteCloneKey(undefined)).toBeNull();
    });

    it('saved servers', () => {
        const records = new servers.RemoteServerRecords<any>(new NativeDatabase(':memory:'));
        for (const step of golden.saved) {
            expectOutcome(step.outcome, () => {
                if (step.do === 'create') return records.create(step.input, step.id, step.now);
                if (step.do === 'update') return records.update(step.id, step.input, step.now);
                if (step.do === 'remove') return records.remove(step.id);
                records.rememberIdentity(step.server, step.identity, step.now);
                return undefined;
            });
            expect(records.list()).toEqual(step.list);
        }
        expect(records.recoverIdentities(0)).toBe(false);
        expect(() => records.validateCreate(undefined)).toThrow('Request body must be a JSON object');
    });

    it('runtimes', () => {
        for (const { server, state, before, health, after } of golden.runtimes) {
            const connections = servers.createRemoteServerConnections();
            const read = () => JSON.parse(connections.runtime(JSON.stringify(server), JSON.stringify(state ?? null)));
            expect(read()).toEqual(before);
            const probe = connections.beginProbe(server.id);
            expect(connections.isCurrent(server.id, probe)).toBe(true);
            connections.endProbe(server.id, JSON.stringify(health));
            expect(connections.isCurrent(server.id, probe)).toBe(false);
            expect(read()).toEqual(after);
        }
    });
});

it('reads 64-bit API fields as numbers', () => {
    const row = servers.runRemoteServerOp<any>({
        op: 'sandboxRow',
        sandbox: { id: 'a', state: 2, chats: [], sizeBytes: 3n * 1024n ** 3n, activityAt: { seconds: 1_797_900_000n, nanos: 0 } },
    });
    expect(row).toMatchObject({ sizeGb: 3, activityAt: '2026-12-22T00:40:00.000Z' });
});
