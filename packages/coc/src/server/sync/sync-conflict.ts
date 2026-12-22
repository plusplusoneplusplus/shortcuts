/**
 * Conflict-resolution kernel for the notes sync engine.
 *
 * Steady-state merge-conflict resolution (AI → simple → keep-remote fallback),
 * the fallback audit trail, and the resolution commit + durable marker live
 * here behind {@link SyncConflictResolver}. The textual merge, the AI prompt,
 * the answer checks, the commit message and the marker file are native
 * (`coc-native`'s notes sync kernels); this class owns the order and the AI
 * call.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { AIInvoker } from '@plusplusoneplusplus/forge';
import {
    resolveSyncConflictSimple,
    resolveSyncConflictWithAI,
    syncResolutionCommitMessage,
    writeSyncResolutionMarker,
} from '@plusplusoneplusplus/coc-native';
import type {
    NativeSyncResolutionReport,
    NativeSyncResolutionStrategy,
    NativeSyncResolvedFile,
} from '@plusplusoneplusplus/coc-native';
import type { SyncGitRepository } from './sync-git';
import type { SyncLogger } from './sync-types';

/**
 * Resolves merge conflicts for a workspace's sync repo. Prefers the AI resolver,
 * falls back to simple concatenation, and — file by file — records which path
 * each note took so the commit body and status report can enumerate it (the
 * `--theirs` fallback silently drops this device's edit, which is exactly why it
 * is recorded rather than dropped without trace).
 */
export class SyncConflictResolver {
    constructor(
        private readonly git: SyncGitRepository,
        private readonly syncRepoDir: string,
        private readonly logger: SyncLogger,
        private readonly aiInvoker?: AIInvoker,
    ) {}

    /**
     * Resolve every conflicted path left by a pull, commit the resolution, and
     * persist it to a durable marker. Returns the report (for the caller to put
     * on the status), or null when there was nothing to resolve.
     */
    async resolveConflicts(): Promise<NativeSyncResolutionReport | null> {
        const conflictedFiles = await this.git.conflictedFiles();
        if (conflictedFiles.length === 0) return null;

        this.logger.info(`Resolving ${conflictedFiles.length} conflicted file(s)`);

        // Record how each note was resolved as we go, so the commit body and the
        // status report can both enumerate it — the simple path used to be silent,
        // and the `--theirs` fallback silently dropped this device's edit.
        const resolved: NativeSyncResolvedFile[] = [];
        for (const file of conflictedFiles) {
            const filePath = path.join(this.syncRepoDir, file);
            try {
                const content = await fs.promises.readFile(filePath, 'utf8');
                const outcome = await this.resolveFileConflict(file, content);
                await fs.promises.writeFile(filePath, outcome.content, 'utf8');
                await this.git.add(file);
                resolved.push({ path: file, strategy: outcome.strategy });
            } catch (err) {
                this.logger.error(`Failed to resolve conflict in ${file}: ${err}`);
                // Accept theirs as fallback — this discards the local edit, which
                // is exactly why it is recorded rather than dropped silently.
                try {
                    await this.git.checkoutTheirs(file);
                    resolved.push({ path: file, strategy: 'keptRemoteFallback' });
                } catch { /* last resort: skip */ }
            }
        }

        try {
            await this.git.commit(syncResolutionCommitMessage(resolved));
            this.logger.info('Committed conflict resolution');
            // Only once the resolution commit has landed do we record it: the
            // report carries that commit's SHA, and a marker beside the reconcile
            // one lets the panel still show what the merge did after a restart.
            if (resolved.length > 0) {
                return await this.recordResolution(resolved);
            }
        } catch {
            // May already be committed
        }
        return null;
    }

    /**
     * Persist the just-committed resolution to a durable marker and return the
     * report. Read back in the engine's `start()`, so it survives a restart the
     * way the reconcile report does.
     */
    private async recordResolution(files: NativeSyncResolvedFile[]): Promise<NativeSyncResolutionReport> {
        const report: NativeSyncResolutionReport = {
            resolvedAt: new Date().toISOString(),
            files,
            commit: await this.git.headSha(),
        };
        await writeSyncResolutionMarker(this.syncRepoDir, report);
        return report;
    }

    /**
     * Resolve a single file's merge conflicts. Uses AI when available, falls back
     * to simple concatenation-based resolution. Returns the strategy alongside the
     * content so the caller can record which path each note took — the simple path
     * would otherwise leave no trace.
     */
    async resolveFileConflict(
        fileName: string,
        content: string,
    ): Promise<{ content: string; strategy: NativeSyncResolutionStrategy }> {
        if (!this.aiInvoker) {
            return { content: resolveSyncConflictSimple(content), strategy: 'simple' };
        }

        try {
            const resolved = await resolveSyncConflictWithAI(this.aiInvoker, fileName, content);
            this.logger.info(`AI resolved conflict in ${fileName}`);
            return { content: resolved, strategy: 'ai' };
        } catch (err) {
            this.logger.warn(`AI conflict resolution failed for ${fileName}, falling back to simple merge: ${err}`);
            return { content: resolveSyncConflictSimple(content), strategy: 'simple' };
        }
    }
}
