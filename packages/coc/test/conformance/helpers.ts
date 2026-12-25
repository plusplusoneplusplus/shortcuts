import { expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { gapReason, type TargetFactory } from './targets';

/** Awaits a call that must fail with the given Connect code. */
export async function expectCode(call: Promise<unknown>, code: Code): Promise<ConnectError> {
    let error: unknown;
    try {
        await call;
    } catch (e) {
        error = e;
    }
    expect(error, `expected Connect code ${Code[code]}`).toBeInstanceOf(ConnectError);
    expect(Code[(error as ConnectError).code]).toBe(Code[code]);
    return error as ConnectError;
}

/** A label unique to one test run, so runs against a shared server don't collide. */
export function uniqueLabel(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * `it` for a check that some targets can't meet: on a target whose gaps
 * name one of `checks`, the test is skipped and its name carries the reason.
 */
export function itUnlessGap(factory: TargetFactory, ...checks: string[]) {
    const reason = checks.map(check => gapReason(factory, check)).find(Boolean);
    return (name: string, fn: () => Promise<void> | void) => reason
        ? it.skip(`${name} [skipped on ${factory.name}: ${reason}]`, fn)
        : it(name, fn);
}
