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
 * name `check`, the test is skipped and its name carries the reason.
 */
export function itUnlessGap(factory: TargetFactory, check: string) {
    const reason = gapReason(factory, check);
    return (name: string, fn: () => Promise<void> | void) => reason
        ? it.skip(`${name} [skipped on ${factory.name}: ${reason}]`, fn)
        : it(name, fn);
}
