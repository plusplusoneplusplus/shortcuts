/**
 * SessionManager — tracks and aborts active Copilot SDK sessions.
 *
 * Extracted from CopilotSDKService so session lifecycle logic is independently
 * testable without pulling in the full service. Has no dependency on
 * CopilotSDKService.
 */

import { abortWithShells, type CopilotTasksSession } from './copilot-background-shells';
import { createSessionLogger } from './logger';
import type { Attachment } from './types';

/**
 * Minimal interface for a session that can be tracked and aborted.
 * The SDK's `CopilotSession` is a strict superset and is structurally
 * compatible.
 */
export interface IAbortableSession {
    sessionId: string;
    disconnect(): Promise<void>;
}

/** A running turn that can accept a steered message. */
export interface SteerTarget {
    steer(prompt: string, attachments?: Attachment[]): Promise<boolean>;
}

/**
 * Tracks in-flight sessions and provides abort / inspection helpers.
 */
export class SessionManager {
    private readonly activeSessions = new Map<string, IAbortableSession>();
    private readonly steerTargets = new Map<string, SteerTarget>();

    /**
     * Register an active session for potential cancellation.
     */
    track(session: IAbortableSession): void {
        this.activeSessions.set(session.sessionId, session);
    }

    /**
     * Remove a session from tracking (called when the session ends normally).
     */
    untrack(sessionId: string): void {
        this.activeSessions.delete(sessionId);
    }

    /**
     * Register the running turn that owns `sessionId` as the steer target.
     * Lives only as long as that turn: call the returned function when the
     * turn ends. A newer turn on the same session replaces the target, and a
     * stale release never removes the newer one.
     */
    attachSteerTarget(sessionId: string, target: SteerTarget): () => void {
        this.steerTargets.set(sessionId, target);
        return () => {
            if (this.steerTargets.get(sessionId) === target) this.steerTargets.delete(sessionId);
        };
    }

    /**
     * Send `prompt` into the running turn of `sessionId`. Returns false when no
     * turn is running or the turn is already settling — the caller queues.
     */
    async steer(sessionId: string, prompt: string, attachments?: Attachment[]): Promise<boolean> {
        const target = this.steerTargets.get(sessionId);
        if (!target) return false;
        return attachments?.length ? target.steer(prompt, attachments) : target.steer(prompt);
    }

    /**
     * Soft-abort an active session by calling the SDK's abort() method.
     * This signals the CLI to stop in-flight work without disconnecting the session.
     * The streaming promise settles with a partial result; the request-runner
     * finally block handles disconnect() and untrack().
     *
     * Falls back to hard disconnect if abort() is unavailable or fails.
     *
     * @returns `true` if the session was found and soft-aborted, `false` otherwise.
     */
    async softAbort(sessionId: string): Promise<boolean> {
        const sessionLog = createSessionLogger(sessionId);

        const session = this.activeSessions.get(sessionId);
        if (!session) {
            sessionLog.debug('Session not found for soft abort');
            return false;
        }

        sessionLog.debug('Soft-aborting session');

        try {
            if ('abort' in session && typeof (session as any).abort === 'function') {
                await abortWithShells(session as CopilotTasksSession, () => (session as any).abort());
                sessionLog.debug('Session soft-aborted successfully');
                return true;
            }
            // No abort method — fall back to hard disconnect
            sessionLog.debug('Session has no abort() — falling back to hard disconnect');
            await session.disconnect();
            this.activeSessions.delete(sessionId);
            return true;
        } catch (error) {
            sessionLog.error(
                { err: error instanceof Error ? error : undefined },
                'Error soft-aborting session — falling back to hard disconnect',
            );
            try { await session.disconnect(); } catch { /* best effort */ }
            this.activeSessions.delete(sessionId);
            return false;
        }
    }

    /**
     * Abort an active session by its ID.
     * Disconnects the session and removes it from tracking.
     *
     * @returns `true` if the session was found and aborted, `false` otherwise.
     */
    async abort(sessionId: string): Promise<boolean> {
        const sessionLog = createSessionLogger(sessionId);

        const session = this.activeSessions.get(sessionId);
        if (!session) {
            sessionLog.debug('Session not found for abort');
            return false;
        }

        sessionLog.debug('Aborting session');

        try {
            await abortWithShells(session as CopilotTasksSession, () => session.disconnect());
            this.activeSessions.delete(sessionId);
            sessionLog.debug('Session aborted successfully');
            return true;
        } catch (error) {
            sessionLog.error(
                { err: error instanceof Error ? error : undefined },
                'Error aborting session',
            );
            // Still remove from tracking even if disconnect failed
            this.activeSessions.delete(sessionId);
            return false;
        }
    }

    /**
     * Abort all active sessions, then clear the tracking map.
     * Uses `Promise.allSettled` so individual failures do not block others.
     */
    async abortAll(): Promise<void> {
        const abortPromises: Promise<void>[] = [];
        for (const [sessionId] of this.activeSessions) {
            abortPromises.push(this.abort(sessionId).then(() => {}));
        }
        await Promise.allSettled(abortPromises);
        this.activeSessions.clear();
    }

    /**
     * Returns `true` if the session is currently tracked as active.
     */
    has(sessionId: string): boolean {
        return this.activeSessions.has(sessionId);
    }

    /**
     * Returns the number of currently active (tracked) sessions.
     */
    count(): number {
        return this.activeSessions.size;
    }
}
