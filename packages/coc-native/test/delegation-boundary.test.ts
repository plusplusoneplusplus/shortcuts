/**
 * The job ledger through the built addon:
 * replays `rust/core/tests/fixtures/delegation/golden.json` (what coc's
 * pre-port TypeScript answered; its generator describes the case format).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
    DelegationShapeError, loadNativeDelegation, readDelegatedJobs, registerDelegatedJob,
} from '../src/index';

type Json = any;
const golden: { bases: Record<string, Json>; cases: { base: string; patch: [string, Json][]; answer: Json }[] } = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/delegation/golden.json'), 'utf8'));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-boundary-'));
fs.writeFileSync(path.join(dataDir, 'server-identity.json'), JSON.stringify({ serverIdentity: '11111111-1111-4111-8111-111111111111' }));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function expand(value: Json): Json {
    if (!value || typeof value !== 'object') return value;
    if (value.$undefined) return undefined;
    if (value.$repeat) {
        const [part, count] = value.$repeat;
        return Array.isArray(part) ? Array(count).fill(part[0]) : part.repeat(count);
    }
    return Array.isArray(value) ? value.map(expand) : Object.fromEntries(Object.entries(value).map(([key, field]) => [key, expand(field)]));
}

function operation(base: string, patch: [string, Json][]): Json {
    const op = structuredClone(golden.bases[base]);
    for (const [where, value] of patch) {
        const keys = where.split('/');
        const last = keys.pop()!;
        const owner = keys.reduce((inner, key) => inner[key], op);
        const next = expand(value);
        if (next === undefined) delete owner[last];
        else owner[last] = next;
    }
    return op;
}

function fill(answer: Json, op: Json): Json {
    if (!answer || typeof answer !== 'object') return answer;
    if (answer.$same) return answer.$same.split('/').reduce((value: Json, key: string) => value[key], op);
    return Array.isArray(answer) ? answer.map(item => fill(item, op)) : Object.fromEntries(Object.entries(answer).map(([key, field]) => [key, fill(field, op)]));
}

describe('delegation boundary', () => {
    it('answers every recorded step the same way', () => {
        const { delegationRun } = loadNativeDelegation();
        for (const { base, patch, answer } of golden.cases) {
            const op = operation(base, patch);
            const input = { ...op, dataDir };
            expect(JSON.parse(delegationRun(JSON.stringify(input))), JSON.stringify([base, patch])).toEqual(fill(answer, op));
        }
    });

    it('throws a shape error with its issues, and a plain error otherwise', () => {
        const refused = (work: () => unknown) => { try { work(); } catch (error) { return error as DelegationShapeError; } };
        const shape = refused(() => registerDelegatedJob({ workspaceId: 'repo', saved: undefined, dataDir }, { id: 'job', title: 5, parent: 'secret' } as never, '2026-12-01T10:00:00.000Z'))!;
        expect(shape).toBeInstanceOf(DelegationShapeError);
        expect(shape.issues[0]).toMatchObject({ code: 'invalid_type', path: ['parent'] });
        expect(shape.message).not.toContain('secret');
        const plain = refused(() => readDelegatedJobs({ ...operation('jobs.list', []), workspaceId: 'other', dataDir }))!;
        expect(plain).not.toBeInstanceOf(DelegationShapeError);
        expect(plain.message).toBe('Invalid delegated job ownership or duplicate identity in other');
    });

    it('keeps where a reply goes', () => {
        const chat = { workspaceId: 'group-a', processId: 'chat' };
        const replyTo = { serverIdentity: 'other', workspaceId: 'group-b', jobId: 'project-message-1' };
        const { rows } = registerDelegatedJob({ workspaceId: 'group-a', saved: undefined, dataDir }, {
            id: 'peer:other:project-message-1', kind: 'project-message', title: 'Message', parent: chat, child: { ...chat, requestId: 'peer:other:project-message-1' }, replyTo,
        }, '2026-12-01T10:00:00.000Z');
        expect(readDelegatedJobs({ workspaceId: 'group-a', saved: rows, dataDir })[0].replyTo).toEqual(replyTo);
    });
});
