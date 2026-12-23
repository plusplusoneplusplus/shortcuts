/**
 * Native calls that reach back into the server: the addon asks for an
 * operation by name (`{ op, args }`) and every answer, the call's own too, is
 * `{ ok? }` or `{ error }` as JSON text.
 */

/** Server operations by name, called with positional arguments. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NativeHost = Record<string, (...args: any[]) => unknown>;

/** A refusal by the native code itself, not one of the host's operations. */
export class NativeCallError extends Error {}

/** Errors the host raised during one call, so the original can be rethrown. */
class HostErrors {
    private readonly errors: unknown[] = [];

    envelope(error: unknown): string {
        const id = this.errors.push(error) - 1;
        const { message, name } = error instanceof Error ? error : { message: String(error), name: undefined };
        return JSON.stringify({ error: { message, name, id } });
    }

    settle<T>(text: string): T {
        const { ok, error } = JSON.parse(text) as { ok?: T; error?: { message: string; id?: number } };
        if (!error) return ok as T;
        throw error.id === undefined ? new NativeCallError(error.message) : this.errors[error.id];
    }
}

function callOperation(host: NativeHost, request: string): unknown {
    const { op, args } = JSON.parse(request) as { op: string; args: unknown[] };
    const operation = host[op];
    if (!operation) throw new Error(`native call host has no operation ${op}`);
    return operation(...args);
}

type ToJson = (value: unknown) => string;
const toJson: ToJson = value => JSON.stringify(value) ?? 'null';

/** Make a native call whose host operations may answer later. An error one of them raised comes back as the same object. */
export async function callWithHost<T>(host: NativeHost, call: (toJson: ToJson, host: (request: string) => Promise<string>) => Promise<string>): Promise<T> {
    const errors = new HostErrors();
    return errors.settle<T>(await call(toJson, async request => {
        try {
            return JSON.stringify({ ok: await callOperation(host, request) });
        } catch (error) {
            return errors.envelope(error);
        }
    }));
}

/** {@link callWithHost} to the end on this thread, for hosts whose operations are all synchronous. */
export function callWithHostSync<T>(host: NativeHost, call: (toJson: ToJson, host: (request: string) => string) => string): T {
    const errors = new HostErrors();
    return errors.settle<T>(call(toJson, request => {
        try {
            return JSON.stringify({ ok: callOperation(host, request) });
        } catch (error) {
            return errors.envelope(error);
        }
    }));
}

/** The host function for native code that keeps it for longer than one call; its errors cross as messages. */
export function answerRequests(host: NativeHost): (request: string) => Promise<string> {
    return async request => {
        try {
            return JSON.stringify({ ok: await callOperation(host, request) });
        } catch (error) {
            return JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } });
        }
    };
}
