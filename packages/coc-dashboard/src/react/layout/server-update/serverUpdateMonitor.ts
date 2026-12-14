/**
 * serverUpdateMonitor — tells an open tab when the server it talks to now
 * serves different dashboard code than the tab loaded.
 *
 * The page carries the build id of its own bundle (`__DASHBOARD_CONFIG__.buildId`)
 * and `/api/health` reports the build id the server serves now. Both are
 * content hashes of the bundle, so a restart with the same code keeps the same
 * id and shows nothing.
 *
 * Only a successful read that names a different build counts as an update. A
 * failed read, a missing field (older server) or a page without a build id
 * leaves the state as it is: a 404 or network error is never proof of a new
 * version. A read that names the page's own build clears the notice (the
 * server went back to this code). Dismissing hides the notice for that build
 * only; a later, different build shows it again.
 */

export interface ServerUpdateState {
    /** Build id the server serves when it differs from this page's, else null. */
    updateBuildId: string | null;
    /** Whether the reload notice should show (an update the user has not dismissed). */
    visible: boolean;
}

export interface ServerUpdateMonitorOptions {
    /** Build id embedded in this page; without one the monitor never reports an update. */
    pageBuildId: string | undefined;
    /** Reads the server's current build id; `undefined` or a throw means "unknown". */
    readServerBuildId: () => Promise<string | undefined>;
    /** Called after every state change. */
    onChange?: (state: ServerUpdateState) => void;
}

export interface ServerUpdateMonitor {
    /**
     * Read the server's build id and update the state. Calls made while a read
     * runs are folded into one more read after it, so the last caller always
     * sees a read that started after its call.
     */
    check(): Promise<void>;
    /** Hide the notice for the build it shows now. */
    dismiss(): void;
    getState(): ServerUpdateState;
}

export function createServerUpdateMonitor(options: ServerUpdateMonitorOptions): ServerUpdateMonitor {
    const { pageBuildId, readServerBuildId, onChange } = options;
    let updateBuildId: string | null = null;
    let dismissedBuildId: string | null = null;
    let running: Promise<void> | null = null;
    let rerun = false;

    const getState = (): ServerUpdateState => ({
        updateBuildId,
        visible: updateBuildId !== null && updateBuildId !== dismissedBuildId,
    });

    const apply = (serverBuildId: string | undefined): void => {
        if (!pageBuildId || !serverBuildId) {return;}
        const next = serverBuildId === pageBuildId ? null : serverBuildId;
        if (next === updateBuildId) {return;}
        updateBuildId = next;
        onChange?.(getState());
    };

    const readOnce = async (): Promise<void> => {
        let serverBuildId: string | undefined;
        try {
            serverBuildId = await readServerBuildId();
        } catch {
            return; // Unknown, not a version change.
        }
        apply(typeof serverBuildId === 'string' ? serverBuildId : undefined);
    };

    const check = (): Promise<void> => {
        if (!pageBuildId) {return Promise.resolve();}
        if (running) {
            rerun = true;
            return running;
        }
        running = (async () => {
            try {
                do {
                    rerun = false;
                    await readOnce();
                } while (rerun);
            } finally {
                running = null;
            }
        })();
        return running;
    };

    const dismiss = (): void => {
        if (updateBuildId === null || dismissedBuildId === updateBuildId) {return;}
        dismissedBuildId = updateBuildId;
        onChange?.(getState());
    };

    return { check, dismiss, getState };
}
