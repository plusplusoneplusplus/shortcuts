/**
 * Pure types, no runtime dependencies. Safe to import from server and client code.
 */

// ── Per-repo preference config ──────────────────────────────────────

/** Auto-commit scheduling settings within NotesGitConfig. */
export interface NotesGitAutoCommitConfig {
    /** Whether periodic auto-commit is enabled. */
    enabled: boolean;
    /** Interval between auto-commits in milliseconds (default: 1 800 000 = 30 min). */
    intervalMs?: number;
}

/** Per-repo preference block for notes git tracking. */
export interface NotesGitConfig {
    /** Whether the notes directory has been git-initialized. */
    enabled: boolean;
    /** Auto-commit scheduling settings. */
    autoCommit?: NotesGitAutoCommitConfig;
    /**
     * GitHub remote URL used by the destructive "Reset from origin" action.
     * When set, the notes dir can be wiped and re-cloned from this origin.
     * Empty/unset disables the reset action.
     */
    remoteUrl?: string;
    /** Branch to reset from; defaults to `main` at reset time when unset/blank. */
    branch?: string;
}

/**
 * Result of a two-way notes sync with the configured origin remote.
 * Non-destructive counterpart to the reset-from-origin flow.
 */
export interface NotesGitSyncResult {
    /** Branch that was synced (defaults to `main` when unset/blank). */
    branch: string;
    /** True when pending local changes were committed before syncing. */
    committed: boolean;
    /** True when remote commits were integrated (rebased) into the local repo. */
    pulled: boolean;
    /** True when local commits were pushed to origin. */
    pushed: boolean;
}
