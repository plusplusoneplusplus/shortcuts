/**
 * Tests for schedule REST body parsing.
 *
 * Error messages are the API contract, so they are asserted verbatim.
 */

import { describe, it, expect } from 'vitest';
import {
    parseScheduleCreateBody,
    parseScheduleUpdateBody,
    validateScheduleInput,
} from '../../src/server/schedule/schedule-request-parser';

function validBody(overrides: Record<string, unknown> = {}) {
    return { name: 'Daily', target: 'daily.md', cron: '0 9 * * *', ...overrides };
}

function expectError<T>(result: { ok: boolean; error?: string }, message: string) {
    expect(result.ok).toBe(false);
    expect(result.error).toBe(message);
}

describe('parseScheduleCreateBody', () => {
    it('applies defaults for every optional field', () => {
        const result = parseScheduleCreateBody(validBody());
        expect(result.ok).toBe(true);
        expect(result.ok && result.value).toEqual({
            name: 'Daily',
            target: 'daily.md',
            cron: '0 9 * * *',
            params: {},
            onFailure: 'notify',
            status: 'active',
            targetType: 'prompt',
            outputFolder: undefined,
            model: undefined,
            mode: 'autopilot',
            provider: undefined,
        });
    });

    it('trims name, target, cron, outputFolder, and model', () => {
        const result = parseScheduleCreateBody(validBody({
            name: '  Daily  ',
            target: '  daily.md  ',
            cron: '  0 9 * * *  ',
            outputFolder: '  /tmp/out  ',
            model: '  claude-opus-5  ',
        }));
        expect(result.ok && result.value).toMatchObject({
            name: 'Daily',
            target: 'daily.md',
            cron: '0 9 * * *',
            outputFolder: '/tmp/out',
            model: 'claude-opus-5',
        });
    });

    it('keeps explicit non-default values', () => {
        const result = parseScheduleCreateBody(validBody({
            params: { flavor: 'x' },
            onFailure: 'stop',
            status: 'paused',
            targetType: 'script',
            mode: 'ask',
            provider: 'claude',
        }));
        expect(result.ok && result.value).toMatchObject({
            params: { flavor: 'x' },
            onFailure: 'stop',
            status: 'paused',
            targetType: 'script',
            mode: 'ask',
            provider: 'claude',
        });
    });

    it.each([
        [{ name: '   ' }, 'Missing required field: name'],
        [{ target: '' }, 'Missing required field: target'],
        [{ cron: 'not-a-cron' }, 'Invalid cron expression: not-a-cron'],
        [{ onFailure: 'explode' }, 'Invalid onFailure: explode. Valid values: notify, stop'],
        [{ status: 'sleeping' }, 'Invalid status: sleeping. Valid values: active, paused, stopped'],
        [{ targetType: 'pipeline' }, 'Invalid targetType: pipeline. Valid values: prompt, script'],
        [{ mode: 'ralph' }, 'Invalid mode: ralph. Valid values: ask, autopilot'],
        [{ provider: 'gpt' }, 'Invalid provider: gpt. Valid values: copilot, codex, claude, opencode'],
    ])('rejects %j', (overrides, message) => {
        expectError(parseScheduleCreateBody(validBody(overrides)), message);
    });

    it('accepts a schedule with no cron, which then has no recurring trigger', () => {
        for (const cron of [undefined, null, '']) {
            const result = parseScheduleCreateBody(validBody({ cron }));
            expect(result.ok && result.value.cron).toBeUndefined();
        }
    });

    it('exposes the same checks through validateScheduleInput', () => {
        expect(validateScheduleInput(validBody())).toEqual({ valid: true });
        expect(validateScheduleInput(validBody({ name: '' })))
            .toEqual({ valid: false, error: 'Missing required field: name' });
    });
});

describe('parseScheduleCreateBody chatPolicy', () => {
    it('stores one-per-item, drops the default and rejects unknown values', () => {
        const kept = parseScheduleCreateBody(validBody({ chatPolicy: 'one-per-item' }));
        expect(kept.ok && kept.value.chatPolicy).toBe('one-per-item');
        const dflt = parseScheduleCreateBody(validBody({ chatPolicy: 'new-per-run' }));
        expect(dflt.ok && dflt.value.chatPolicy).toBeUndefined();
        expectError(parseScheduleCreateBody(validBody({ chatPolicy: 'reuse' })), 'Invalid chatPolicy: reuse. Valid values: new-per-run, one-per-item');
    });
});

describe('parseScheduleCreateBody events', () => {
    it('keeps valid events and omits an empty list', () => {
        const result = parseScheduleCreateBody(validBody({ events: [{ event: 'release', actions: ['published'] }] }));
        expect(result.ok && result.value.events).toEqual([{ event: 'release', actions: ['published'] }]);
        const empty = parseScheduleCreateBody(validBody({ events: [] }));
        expect(empty.ok && 'events' in empty.value).toBe(false);
    });

    it('rejects invalid events', () => {
        expectError(parseScheduleCreateBody(validBody({ events: 'pull_request' })), 'events must be an array');
        expect(validateScheduleInput(validBody({ events: [{ event: 'issues', actions: ['merged'] }] })))
            .toEqual({ valid: false, error: 'events[0].actions must be a list of: opened, closed, reopened, labeled, unlabeled, assigned, edited' });
    });
});

describe('parseScheduleUpdateBody', () => {
    it('produces an empty update for an empty body', () => {
        const result = parseScheduleUpdateBody({});
        expect(result.ok && result.value).toEqual({});
    });

    it('omits absent fields so they are never cleared', () => {
        const result = parseScheduleUpdateBody({ name: 'Renamed' });
        expect(result.ok && Object.keys(result.value)).toEqual(['name']);
    });

    it('trims the fields it copies', () => {
        const result = parseScheduleUpdateBody({ name: ' N ', target: ' t ', cron: ' 0 9 * * * ' });
        expect(result.ok && result.value).toEqual({ name: 'N', target: 't', cron: '0 9 * * *' });
    });

    it('maps a blank outputFolder or model to undefined (clearing it)', () => {
        const result = parseScheduleUpdateBody({ outputFolder: '', model: '   ' });
        expect(result.ok && result.value).toEqual({ outputFolder: undefined, model: undefined });
        expect(result.ok && 'outputFolder' in result.value).toBe(true);
        expect(result.ok && 'model' in result.value).toBe(true);
    });

    it('accepts an empty or null provider as a clear', () => {
        expect(parseScheduleUpdateBody({ provider: '' })).toEqual({ ok: true, value: { provider: undefined } });
        expect(parseScheduleUpdateBody({ provider: null })).toEqual({ ok: true, value: { provider: undefined } });
    });

    it('maps a null or blank cron to null, which removes the recurring trigger', () => {
        expect(parseScheduleUpdateBody({ cron: null })).toEqual({ ok: true, value: { cron: null } });
        expect(parseScheduleUpdateBody({ cron: '' })).toEqual({ ok: true, value: { cron: null } });
    });

    it('parses events, and maps null or [] to null, which removes them', () => {
        expect(parseScheduleUpdateBody({ events: [{ event: 'issues', actions: ['opened'] }] }))
            .toEqual({ ok: true, value: { events: [{ event: 'issues', actions: ['opened'] }] } });
        expect(parseScheduleUpdateBody({ events: null })).toEqual({ ok: true, value: { events: null } });
        expect(parseScheduleUpdateBody({ events: [] })).toEqual({ ok: true, value: { events: null } });
        expectError(parseScheduleUpdateBody({ events: [{ event: 'push' }] }), 'events[0].event must be one of: pull_request, issues, release, workflow_run');
    });

    it('parses chatPolicy: one-per-item is stored, new-per-run or null clears it', () => {
        expect(parseScheduleUpdateBody({ chatPolicy: 'one-per-item' })).toEqual({ ok: true, value: { chatPolicy: 'one-per-item' } });
        for (const chatPolicy of ['new-per-run', null]) {
            const result = parseScheduleUpdateBody({ chatPolicy });
            expect(result.ok && 'chatPolicy' in result.value && result.value.chatPolicy).toBeUndefined();
        }
        expect(parseScheduleUpdateBody({})).toEqual({ ok: true, value: {} });
        expectError(parseScheduleUpdateBody({ chatPolicy: 'reuse' }), 'Invalid chatPolicy: reuse. Valid values: new-per-run, one-per-item');
    });

    it('preserves params set to an empty object', () => {
        const result = parseScheduleUpdateBody({ params: {} });
        expect(result.ok && result.value).toEqual({ params: {} });
    });

    it.each([
        [{ cron: 'nope' }, 'Invalid cron expression: nope'],
        [{ onFailure: 'explode' }, 'Invalid onFailure: explode'],
        [{ status: 'sleeping' }, 'Invalid status: sleeping'],
        [{ targetType: 'pipeline' }, 'Invalid targetType: pipeline. Valid values: prompt, script'],
        [{ mode: 'ralph' }, 'Invalid mode: ralph. Valid values: ask, autopilot'],
        [{ provider: 'gpt' }, 'Invalid provider: gpt. Valid values: copilot, codex, claude, opencode'],
    ])('rejects %j', (body, message) => {
        expectError(parseScheduleUpdateBody(body), message);
    });
});
