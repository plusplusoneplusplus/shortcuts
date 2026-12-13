import { expect } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';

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
