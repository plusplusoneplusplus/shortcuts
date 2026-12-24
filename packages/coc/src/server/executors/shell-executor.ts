/**
 * Shell Executor
 *
 * Concrete executor that owns shell-script execution: spawning child processes,
 * capturing stdout/stderr, writing output to disk, and handling exit codes.
 *
 * Extends BaseExecutor so it inherits the shared streaming/cancellation
 * plumbing, output-file management, and session lifecycle helpers.
 *
 * When the task queue is coc-server's, the script runs there
 * (`rust/server/src/shell_scripts.rs`); what is made of its result is the same.
 *
 * Must NOT import or reference chat/autopilot logic.
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import { captureProcessTree, forgeQueueTaskTimeout, internalChannel, InternalChannelError, storeOwner, terminateProcessTree } from '@plusplusoneplusplus/coc-native';
import type { RunScriptPayload } from '../tasks/task-types';
import { BaseExecutor } from './base-executor';
import { formatScriptResponse } from '../task-strategies/run-script-strategy';

// ============================================================================
// Types
// ============================================================================

export interface ShellExecutionResult {
    success: boolean;
    response: string;
    result: { stdout: string; stderr: string; exitCode: number | null };
    durationMs: number;
    timedOut: boolean;
}

/** What coc-server says of a script that ended. */
interface ServerScriptResult {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
}

const AREA = 'shell_scripts';

// ============================================================================
// ShellExecutor
// ============================================================================

export class ShellExecutor extends BaseExecutor {
    private readonly defaultWorkingDirectory?: string;

    constructor(store: ProcessStore, dataDir?: string, defaultWorkingDirectory?: string) {
        super(store, dataDir);
        this.defaultWorkingDirectory = defaultWorkingDirectory;
    }

    /**
     * Execute a run-script task: spawn the shell command, capture output,
     * persist it to disk, and return a structured result. `stop` ends the
     * script and every process it started.
     */
    async execute(task: QueuedTask, stop?: AbortSignal): Promise<ShellExecutionResult> {
        const payload = task.payload as unknown as RunScriptPayload;
        const processId = toQueueProcessId(task.id);
        const cwd = payload.workingDirectory || this.defaultWorkingDirectory;

        const shellResult = storeOwner('queue') === 'server'
            ? await this.runInServer(payload.script, cwd, task, stop)
            : await this.spawnScript(payload.script, cwd, task, stop);

        // Persist accumulated output to disk (non-fatal)
        await this.persistOutput(processId, shellResult.response);

        return shellResult;
    }

    // ========================================================================
    // Private helpers
    // ========================================================================

    private async runInServer(
        script: string,
        cwd: string | undefined,
        task: QueuedTask,
        stop?: AbortSignal,
    ): Promise<ShellExecutionResult> {
        if (stop?.aborted) {throw new Error('Task cancelled');}
        const channel = internalChannel();
        const id = randomUUID();
        const end = () => {
            channel.call(AREA, 'stop', { id }).catch(error => getLogger().warn(LogCategory.AI, `[ShellExecutor] Could not stop the script of ${task.id}: ${error instanceof Error ? error.message : String(error)}`));
        };
        stop?.addEventListener('abort', end, { once: true });
        try {
            // As long as the script takes.
            const { stdout, stderr, exitCode, timedOut, durationMs } = await channel.call<ServerScriptResult>(
                AREA, 'run', { id, script, workingDirectory: cwd, timeoutMs: forgeQueueTaskTimeout(task.config.timeoutMs) }, 0);
            const success = !timedOut && exitCode === 0;
            return {
                success,
                response: formatScriptResponse(script, cwd, success, stdout, stderr, exitCode, timedOut, durationMs),
                result: { stdout, stderr, exitCode },
                durationMs,
                timedOut,
            };
        } catch (error) {
            if (error instanceof InternalChannelError && error.code === 'internal' && error.message.startsWith('coc-server: ')) {
                getLogger().warn(LogCategory.AI, `[ShellExecutor] Script of ${task.id} failed: ${error.message}`);
                throw new Error(error.message.slice('coc-server: '.length), { cause: error });
            }
            throw error;
        } finally {
            stop?.removeEventListener('abort', end);
        }
    }

    private spawnScript(
        script: string,
        cwd: string | undefined,
        task: QueuedTask,
        stop?: AbortSignal,
    ): Promise<ShellExecutionResult> {
        const startTime = Date.now();
        if (stop?.aborted) {return Promise.reject(new Error('Task cancelled'));}

        return new Promise((resolve, reject) => {
            const child = spawn(script, [], { shell: true, cwd });

            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let stopped = false;

            const end = () => {
                if (child.pid === undefined) {return;}
                stopped = true;
                captureProcessTree(child.pid).then(terminateProcessTree).then(({ survivors }) => {
                    if (survivors.length > 0) {throw new Error(`still running: ${survivors.join(', ')}`);}
                }).catch(error => {
                    getLogger().warn(LogCategory.AI, `[ShellExecutor] Could not stop the script of ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
                    child.kill();
                });
            };
            const timeoutMs = forgeQueueTaskTimeout(task.config.timeoutMs);
            let timer: NodeJS.Timeout | undefined;
            if (timeoutMs != null && timeoutMs > 0) {
                timer = setTimeout(() => {
                    timedOut = true;
                    if (child.pid === undefined) child.kill();
                    else end();
                }, timeoutMs);
            }
            stop?.addEventListener('abort', end, { once: true });

            child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
            child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

            child.on('error', (err) => {
                stop?.removeEventListener('abort', end);
                if (timer) clearTimeout(timer);
                reject(err);
            });

            child.on('close', (code) => {
                stop?.removeEventListener('abort', end);
                if (timer) clearTimeout(timer);
                const durationMs = Date.now() - startTime;
                // Whatever the shell makes of the end of what it waited for: on
                // Windows that ends first, and a script could seem to succeed.
                const exitCode = timedOut || stopped ? null : code;
                const success = exitCode === 0;
                const response = formatScriptResponse(
                    script, cwd, success, stdout, stderr, exitCode, timedOut, durationMs,
                );
                resolve({
                    success,
                    response,
                    result: { stdout, stderr, exitCode },
                    durationMs,
                    timedOut,
                });
            });
        });
    }
}
