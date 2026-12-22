/**
 * The serve loop (scripts/coc-serve-loop.sh) exports its pid so the restart RPC can
 * ask it to build before stopping this server. The variable is read once at startup
 * and removed, so chats, shells and test servers started by this process never
 * inherit it and cannot signal the real loop.
 */
const ENV_NAME = 'COC_SERVE_LOOP_PID';

let loopPid: number | undefined;
let taken = false;

export function takeServeLoopPid(env: NodeJS.ProcessEnv = process.env): void {
    if (taken) return;
    taken = true;
    const pid = Number(env[ENV_NAME]);
    delete env[ENV_NAME];
    // Only a loop that is this process's direct parent counts: a reused or
    // inherited pid must never receive SIGUSR1 (in Node it opens the debugger).
    if (process.platform !== 'win32' && Number.isInteger(pid) && pid > 1 && pid === process.ppid) {
        loopPid = pid;
    }
}

/** The loop to signal for a restart, or undefined to exit with the restart code. */
export function getServeLoopPid(): number | undefined {
    return loopPid;
}
