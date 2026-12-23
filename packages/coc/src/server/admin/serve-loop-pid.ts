/**
 * The serve loop (scripts/coc-serve-loop.sh) exports its pid so the restart RPC can
 * ask it to build before stopping this server. The variable is read once at startup
 * and removed, so chats, shells and test servers started by this process never
 * inherit it and cannot signal the real loop.
 */
const ENV_NAME = 'COC_SERVE_LOOP_PID';
const VIA_FRONT_ENV_NAME = 'COC_SERVE_LOOP_PID_VIA_FRONT';

let loopPid: number | undefined;
/** This process's parent when the loop was accepted: the loop itself, or coc-server in front of it. */
let parentPid: number | undefined;
let taken = false;

export function takeServeLoopPid(env: NodeJS.ProcessEnv = process.env): void {
    if (taken) return;
    taken = true;
    const pid = Number(env[ENV_NAME]);
    const viaFront = Number(env[VIA_FRONT_ENV_NAME]);
    delete env[ENV_NAME];
    delete env[VIA_FRONT_ENV_NAME];
    if (process.platform === 'win32') return;
    // Only a loop that is this process's direct parent counts: a reused or
    // inherited pid must never receive SIGUSR1 (in Node it opens the debugger).
    if (Number.isInteger(pid) && pid > 1 && pid === process.ppid) {
        loopPid = pid;
        parentPid = process.ppid;
        return;
    }
    // Behind coc-server the parent is the front; `coc serve` checked that the
    // loop is its own parent before passing it on (commands/serve-front.ts).
    if (env.COC_FRONT_SECRET && Number.isInteger(viaFront) && viaFront > 1) {
        loopPid = viaFront;
        parentPid = process.ppid;
    }
}

/** The loop to signal while this process still has the parent it started with, else undefined. */
export function getLiveServeLoopPid(): number | undefined {
    return loopPid !== undefined && process.ppid === parentPid ? loopPid : undefined;
}
