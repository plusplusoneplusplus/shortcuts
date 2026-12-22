/** The `{"value"}` / `{"error"}` JSON `rust/napi/src/workspaces.rs` answers with. */

export interface NativeOpFailure {
    kind: string;
    message: string;
    code?: string;
    status?: number;
}

/** The value; throws what `toError` makes of a failure, else a plain error with Node's `code`. */
export function readAnswer<T>(json: string, toError: (failure: NativeOpFailure) => Error | undefined = () => undefined): T {
    const { value, error } = JSON.parse(json) as { value?: T; error?: NativeOpFailure };
    if (error) {
        throw toError(error) ?? Object.assign(new Error(error.message), error.code ? { code: error.code } : {});
    }
    return value as T;
}
