/**
 * Manages multiple TaskQueueManager instances, one per repository.
 * Provides registry-level operations and aggregated statistics.
 *
 * Features:
 * - Lazy queue creation (getOrCreate pattern)
 * - Repository path normalization
 * - Event forwarding from individual queues
 * - Aggregated stats across all repos
 * - Memory cleanup for removed repos
 *
 * The keys run in Rust, in a `NativeRepoQueueKeys` from coc-native: each
 * repository path resolved as `path.resolve` does, the slot of the queue it
 * names, and their order (a relocated queue goes last). This class holds
 * the queue objects by slot and forwards their events.
 */

import { EventEmitter } from 'events';
import { NativeRepoQueueKeys, forgeQueueRegistryTotals } from '@plusplusoneplusplus/coc-native';
import { TaskQueueManager } from './task-queue-manager';
import {
    TaskQueueManagerOptions,
    QueueStats,
    RegistryStats,
} from './types';

/** Events forwarded from individual queues (with repo path prepended) */
const FORWARDED_EVENTS = [
    'change',
    'taskAdded',
    'taskRemoved',
    'taskUpdated',
    'taskStarted',
    'taskCompleted',
    'taskFailed',
    'taskCancelled',
    'paused',
    'resumed',
    'drain-started',
    'drain-cancelled',
] as const;

/** Registry-level event name mapping for forwarded queue events */
const EVENT_NAME_MAP: Record<string, string> = {
    'change': 'queueChange',
};

export class RepoQueueRegistry extends EventEmitter {
    /** Normalized repo path → queue slot, in Rust */
    private readonly keys = new NativeRepoQueueKeys();

    /** Queue slot → TaskQueueManager */
    private queues: Map<number, TaskQueueManager> = new Map();

    /** Queue slot → array of listener removal functions */
    private listenerCleanup: Map<number, Array<() => void>> = new Map();

    /** Default options for newly created queue managers */
    private readonly defaultQueueOptions: TaskQueueManagerOptions;

    constructor(defaultOptions: TaskQueueManagerOptions = {}) {
        super();
        this.defaultQueueOptions = defaultOptions;
    }

    // ========================================================================
    // Core Operations
    // ========================================================================

    /**
     * Get the queue manager for a repository. Creates a new queue if it doesn't exist.
     * @param repoPath Absolute path to repository (will be normalized)
     * @returns The TaskQueueManager instance for the repository
     */
    getQueueForRepo(repoPath: string): TaskQueueManager {
        const key = this.keys.find(repoPath);
        if (key) {
            return this.queues.get(key.slot) as TaskQueueManager;
        }

        const queue = new TaskQueueManager(this.defaultQueueOptions);
        const added = this.keys.getOrInsert(repoPath);
        this.queues.set(added.slot, queue);
        this.setupQueueEventForwarding(added.slot, added.path, queue);
        this.emit('repoAdded', added.path);

        return queue;
    }

    /**
     * Check if a repository has a registered queue.
     * @param repoPath Repository path to check (will be normalized)
     */
    hasRepo(repoPath: string): boolean {
        return this.keys.find(repoPath) !== undefined;
    }

    /** Move a queue's routing key without replacing its pending work or executor. */
    relocateRepo(previousPath: string, nextPath: string): void {
        const moved = this.keys.relocate(previousPath, nextPath);
        if (!moved) {return;}
        this.removeEventForwarding(moved.slot);
        this.setupQueueEventForwarding(moved.slot, moved.next, this.queues.get(moved.slot) as TaskQueueManager);
    }

    /**
     * Remove a repository's queue and clean up resources.
     * Does NOT call queue.reset() or queue.clear() - just removes the reference.
     * @param repoPath Repository path to remove (will be normalized)
     * @returns true if queue existed and was removed, false if not found
     */
    removeRepo(repoPath: string): boolean {
        const removed = this.keys.remove(repoPath);
        if (!removed) {
            return false;
        }

        this.removeEventForwarding(removed.slot);
        this.queues.delete(removed.slot);
        this.emit('repoRemoved', removed.path);

        return true;
    }

    /**
     * Get all registered repository paths.
     * @returns Array of normalized repository paths (in insertion order)
     */
    getAllRepos(): string[] {
        return this.keys.entries().map(key => key.path);
    }

    /**
     * Get the internal map of all queues (shallow copy).
     */
    getAllQueues(): Map<string, TaskQueueManager> {
        return new Map(this.keys.entries().map(key => [key.path, this.queues.get(key.slot) as TaskQueueManager]));
    }

    // ========================================================================
    // Statistics
    // ========================================================================

    /**
     * Get aggregated statistics across all repositories.
     */
    getStats(): RegistryStats {
        const byRepo: Record<string, QueueStats> = {};
        const all: QueueStats[] = [];

        for (const [repoPath, queue] of this.getAllQueues()) {
            const stats = queue.getStats();
            byRepo[repoPath] = stats;
            all.push(stats);
        }
        const sum = forgeQueueRegistryTotals(all);

        return {
            repoCount: this.queues.size,
            totals: {
                queued: sum.queued,
                running: sum.running,
                completed: sum.completed,
                failed: sum.failed,
                cancelled: sum.cancelled,
                total: sum.total,
            },
            byRepo,
        };
    }

    /**
     * Get statistics for a specific repository.
     * @param repoPath Repository path (will be normalized)
     * @returns QueueStats object if queue exists, undefined if not
     */
    getRepoStats(repoPath: string): QueueStats | undefined {
        const key = this.keys.find(repoPath);
        return key && this.queues.get(key.slot)?.getStats();
    }

    // ========================================================================
    // Lifecycle
    // ========================================================================

    /**
     * Remove all repositories and clear the registry.
     */
    clear(): void {
        for (const key of this.keys.clear()) {
            this.removeEventForwarding(key.slot);
        }
        this.queues.clear();
        this.emit('cleared');
    }

    /**
     * Clean up resources and prepare for shutdown.
     */
    dispose(): void {
        this.clear();
        this.removeAllListeners();
    }

    // ========================================================================
    // Private Helpers
    // ========================================================================

    /**
     * Set up event forwarding from a queue to the registry, naming it `repoPath`.
     */
    private setupQueueEventForwarding(slot: number, repoPath: string, queue: TaskQueueManager): void {
        const cleanups: Array<() => void> = [];

        for (const eventName of FORWARDED_EVENTS) {
            const registryEventName = EVENT_NAME_MAP[eventName] || eventName;
            const handler = (...args: unknown[]) => {
                this.emit(registryEventName, repoPath, ...args);
            };
            queue.on(eventName, handler);
            cleanups.push(() => queue.removeListener(eventName, handler));
        }

        this.listenerCleanup.set(slot, cleanups);
    }

    /**
     * Remove event forwarding for a queue.
     */
    private removeEventForwarding(slot: number): void {
        const cleanups = this.listenerCleanup.get(slot);
        if (cleanups) {
            for (const cleanup of cleanups) {
                cleanup();
            }
            this.listenerCleanup.delete(slot);
        }
    }
}
