/**
 * Job ledger, request journals and remote claims through the built addon:
 * replays `rust/core/tests/fixtures/delegation/golden.json` (what coc's
 * pre-port TypeScript answered; its generator describes the case format).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
    DelegationShapeError, loadNativeDelegation, ownsRemoteDelegationReceipt, parseRemoteClaim, readDelegatedJobs, readRemoteRequests, reserveRemoteRequest,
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
            const input = { ...op, raw: JSON.stringify(op.rows), dataDir };
            expect(JSON.parse(delegationRun(JSON.stringify(input))), JSON.stringify([base, patch])).toEqual(fill(answer, op));
        }
    });

    it('throws a shape error with its issues, and a plain error otherwise', () => {
        const refused = (work: () => unknown) => { try { work(); } catch (error) { return error as DelegationShapeError; } };
        const shape = refused(() => parseRemoteClaim({ version: 1, proofToken: 'secret-token' }))!;
        expect(shape).toBeInstanceOf(DelegationShapeError);
        expect(shape.issues[0]).toMatchObject({ code: 'invalid_type', path: ['requestId'] });
        expect(shape.message).not.toContain('secret-token');
        const plain = refused(() => readDelegatedJobs({ ...operation('jobs.list', []), workspaceId: 'other', dataDir }))!;
        expect(plain).not.toBeInstanceOf(DelegationShapeError);
        expect(plain.message).toBe('Invalid delegated job ownership or duplicate identity in other');
    });

    it('tells an invalid reservation from a damaged journal', () => {
        const { rows, serverIdentity, workspaceId, input, ...made } = operation('requests.reserve', []);
        const journal = { workspaceId, serverIdentity, raw: JSON.stringify(rows) };
        expect(reserveRemoteRequest(journal, { ...made, input: { ...input, title: '' } }).invalid?.issues[0].path).toEqual(['title']);
        expect(() => reserveRemoteRequest({ ...journal, raw: '{' }, { ...made, input })).toThrow('not valid JSON');
        expect(readRemoteRequests({ ...journal, raw: undefined })).toEqual([]);
    });

    it('owns no receipt without a digest', () => {
        expect(ownsRemoteDelegationReceipt(undefined, 'ab'.repeat(32))).toBe(false);
    });
});
