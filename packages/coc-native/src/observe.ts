/**
 * Opt-in timing of synchronous native calls (SQLite above all), so the server
 * can tell how much of a slow request was spent in the database.
 *
 * Every native SQLite call runs on the Node thread; while it runs nothing else
 * does. With an observer set, each call through a store handle reports its
 * kind (`process`, `sql`, `queue`, `taskGroup`), its name (the store method,
 * or the statement's SQL for prepared statements) and how long the call held
 * the thread. Promise-returning methods report only their synchronous part,
 * which is the part that blocks.
 */

export type NativeCallObserver = (kind: string, op: string, ms: number) => void;

let observer: NativeCallObserver | undefined;

/** Receive every observed native call; `undefined` stops. */
export function setNativeCallObserver(next: NativeCallObserver | undefined): void {
    observer = next;
}

/**
 * `handle` with its methods timed for the observer. `name` labels every
 * method (a prepared statement's SQL); without it each call is labelled by
 * method name. Costs one check per call while no observer is set.
 */
export function observed<T extends object>(handle: T, kind: string, name?: string): T {
    return new Proxy(handle, {
        get(target, prop) {
            const value = Reflect.get(target, prop) as unknown;
            if (typeof value !== 'function') return value;
            const method = value as (...args: unknown[]) => unknown;
            return (...args: unknown[]) => {
                const watch = observer;
                if (!watch) return method.apply(target, args);
                const start = performance.now();
                try {
                    return method.apply(target, args);
                } finally {
                    watch(kind, name ?? String(prop), performance.now() - start);
                }
            };
        },
    });
}
