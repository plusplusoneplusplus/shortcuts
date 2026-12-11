/**
 * The Pull Requests tab's Team roster.
 *
 * One record per coworker in the `pr-coworker-roster` collection of the SQLite
 * `documents` table, keyed by {@link pullRequestCoworkerRosterEntryKey}. The
 * workspace id is the PR storage id (the origin id when origin-scoped), or
 * `[storageId, repoId]` as JSON for a pre-origin workspace/repo scope.
 *
 * Legacy JSON files (`~/.coc/repos/<storageId>/pr-coworker-roster/*.json`,
 * including pre-origin workspace/repo files) are merged in on first access to
 * a scope, newest `addedAt` winning per coworker, and then deleted.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '../storage/document-collection';
import {
    isPullRequestOriginScoped,
    resolvePullRequestLegacyScopes,
    resolvePullRequestStorageId,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';

export const MAX_PR_COWORKER_ID_LENGTH = 256;
export const MAX_PR_COWORKER_DISPLAY_NAME_LENGTH = 200;
export const MAX_PR_COWORKER_EMAIL_LENGTH = 320;
export const MAX_PR_COWORKER_AVATAR_URL_LENGTH = 2048;

export interface PullRequestCoworkerRosterEntry {
    id: string;
    displayName: string;
    /** Provider login/username (e.g. GitHub login). Used for per-author PR queries. */
    login?: string;
    email?: string;
    avatarUrl?: string;
    addedAt: string;
}

export interface PullRequestCoworkerRosterPaths {
    /** Absolute path to the legacy JSON file. */
    filePath: string;
    dir: string;
}

export type PullRequestCoworkerRosterValidation =
    | {
        ok: true;
        entry: {
            id: string;
            displayName: string;
            login?: string;
            email?: string;
            avatarUrl?: string;
        };
    }
    | { ok: false; error: string };

function sanitizeKeyPart(part: string): string {
    return part.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Where the pre-SQLite JSON file for a scope lived. */
export function legacyPullRequestCoworkerRosterPaths(
    dataDir: string,
    workspaceId: string,
    repoId: string,
    scope?: PullRequestStorageScopeInput,
): PullRequestCoworkerRosterPaths {
    const storageId = resolvePullRequestStorageId(workspaceId, scope);
    const dir = getRepoDataPath(dataDir, storageId, 'pr-coworker-roster');
    const fileName = isPullRequestOriginScoped(workspaceId, scope)
        ? 'index.json'
        : `${sanitizeKeyPart(repoId)}.json`;
    const filePath = path.join(dir, fileName);
    return { filePath, dir };
}

function sanitizeOptionalString(
    value: unknown,
    fieldName: string,
    maxLength: number,
): { ok: true; value?: string } | { ok: false; error: string } {
    if (value === undefined || value === null) return { ok: true };
    if (typeof value !== 'string') return { ok: false, error: `${fieldName} must be a string when provided` };
    const trimmed = value.trim();
    if (!trimmed) return { ok: true };
    if (trimmed.length > maxLength) {
        return { ok: false, error: `${fieldName} must be at most ${maxLength} characters` };
    }
    return { ok: true, value: trimmed };
}

function sanitizeAvatarUrl(value: unknown): { ok: true; avatarUrl?: string } | { ok: false; error: string } {
    if (value === undefined || value === null) return { ok: true };
    if (typeof value !== 'string') return { ok: false, error: 'avatarUrl must be a string when provided' };
    const trimmed = value.trim();
    if (!trimmed) return { ok: true };
    if (trimmed.length > MAX_PR_COWORKER_AVATAR_URL_LENGTH) {
        return { ok: false, error: `avatarUrl must be at most ${MAX_PR_COWORKER_AVATAR_URL_LENGTH} characters` };
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, error: 'avatarUrl must be a valid URL' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'avatarUrl must use http or https' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, error: 'avatarUrl must not contain credentials' };
    }

    parsed.search = '';
    parsed.hash = '';
    return { ok: true, avatarUrl: parsed.toString() };
}

export function validatePullRequestCoworkerRosterInput(input: unknown): PullRequestCoworkerRosterValidation {
    if (!input || typeof input !== 'object') {
        return { ok: false, error: 'body must be a JSON object' };
    }

    const body = input as Record<string, unknown>;
    const idResult = sanitizeOptionalString(body.id, 'id', MAX_PR_COWORKER_ID_LENGTH);
    if (!idResult.ok) return idResult;

    if (typeof body.displayName !== 'string') {
        return { ok: false, error: 'displayName must be a non-empty string' };
    }
    const displayName = body.displayName.trim();
    if (!displayName) {
        return { ok: false, error: 'displayName must be a non-empty string' };
    }
    if (displayName.length > MAX_PR_COWORKER_DISPLAY_NAME_LENGTH) {
        return { ok: false, error: `displayName must be at most ${MAX_PR_COWORKER_DISPLAY_NAME_LENGTH} characters` };
    }

    const emailResult = sanitizeOptionalString(body.email, 'email', MAX_PR_COWORKER_EMAIL_LENGTH);
    if (!emailResult.ok) return emailResult;

    const loginResult = sanitizeOptionalString(body.login, 'login', MAX_PR_COWORKER_ID_LENGTH);
    if (!loginResult.ok) return loginResult;

    const avatarUrlResult = sanitizeAvatarUrl(body.avatarUrl);
    if (!avatarUrlResult.ok) return avatarUrlResult;

    return {
        ok: true,
        entry: {
            id: idResult.value ?? '',
            displayName,
            ...(loginResult.value ? { login: loginResult.value } : {}),
            ...(emailResult.value ? { email: emailResult.value } : {}),
            ...(avatarUrlResult.avatarUrl ? { avatarUrl: avatarUrlResult.avatarUrl } : {}),
        },
    };
}

function isCoworkerRosterEntry(value: unknown): value is PullRequestCoworkerRosterEntry {
    if (!value || typeof value !== 'object') return false;
    const entry = value as Partial<PullRequestCoworkerRosterEntry>;
    return (
        typeof entry.id === 'string' &&
        typeof entry.displayName === 'string' &&
        typeof entry.addedAt === 'string' &&
        (entry.email === undefined || typeof entry.email === 'string') &&
        (entry.avatarUrl === undefined || typeof entry.avatarUrl === 'string')
    );
}

export function pullRequestCoworkerRosterEntryKey(
    entry: Pick<PullRequestCoworkerRosterEntry, 'id' | 'displayName'>,
): string {
    const id = entry.id.trim();
    return (id || entry.displayName).trim().toLowerCase();
}

/** Entries of a legacy file, or `undefined` when it is missing or unreadable. */
function readLegacyFile(filePath: string): PullRequestCoworkerRosterEntry[] | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
        return undefined;
    }
    const entries = (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { entries?: unknown }).entries)
    )
        ? (parsed as { entries: unknown[] }).entries
        : [];
    return entries.filter(isCoworkerRosterEntry);
}

const COLLECTION = 'pr-coworker-roster';

function oldestFirst(a: PullRequestCoworkerRosterEntry, b: PullRequestCoworkerRosterEntry): number {
    return a.addedAt.localeCompare(b.addedAt)
        || pullRequestCoworkerRosterEntryKey(a).localeCompare(pullRequestCoworkerRosterEntryKey(b));
}

export class PullRequestCoworkerRosterStore {
    private readonly docs: DocumentCollection<PullRequestCoworkerRosterEntry>;
    private readonly imported = new Set<string>();

    constructor(db: NativeDatabase, private readonly dataDir: string) {
        this.docs = new DocumentCollection<PullRequestCoworkerRosterEntry>(db, COLLECTION);
    }

    /** The roster for a scope, oldest first. */
    list(workspaceId: string, repoId: string, scope?: PullRequestStorageScopeInput): PullRequestCoworkerRosterEntry[] {
        return this.docs.list(this.scope(workspaceId, repoId, scope)).sort(oldestFirst);
    }

    /** Add a coworker, or update one with the same key while keeping its `addedAt`. */
    add(
        workspaceId: string,
        repoId: string,
        entry: {
            id: string;
            displayName: string;
            login?: string;
            email?: string;
            avatarUrl?: string;
        },
        options?: { addedAt?: string },
        scope?: PullRequestStorageScopeInput,
    ): PullRequestCoworkerRosterEntry[] {
        const rosterScope = this.scope(workspaceId, repoId, scope);
        const nextEntry: PullRequestCoworkerRosterEntry = {
            id: entry.id,
            displayName: entry.displayName,
            ...(entry.login ? { login: entry.login } : {}),
            ...(entry.email ? { email: entry.email } : {}),
            ...(entry.avatarUrl ? { avatarUrl: entry.avatarUrl } : {}),
            addedAt: options?.addedAt ?? new Date().toISOString(),
        };
        this.docs.update(rosterScope, pullRequestCoworkerRosterEntryKey(nextEntry), current =>
            current ? { ...nextEntry, addedAt: current.addedAt } : nextEntry);
        return this.list(workspaceId, repoId, scope);
    }

    /** Remove the coworker with this key (case-insensitive); returns the remaining roster. */
    remove(
        workspaceId: string,
        repoId: string,
        coworkerKey: string,
        scope?: PullRequestStorageScopeInput,
    ): PullRequestCoworkerRosterEntry[] {
        this.docs.delete(this.scope(workspaceId, repoId, scope), coworkerKey.trim().toLowerCase());
        return this.list(workspaceId, repoId, scope);
    }

    /** Resolve the collection workspace id for a scope, importing its legacy files first. */
    private scope(workspaceId: string, repoId: string, scope?: PullRequestStorageScopeInput): string {
        const storageId = resolvePullRequestStorageId(workspaceId, scope);
        const originScoped = isPullRequestOriginScoped(workspaceId, scope);
        const rosterScope = originScoped ? storageId : JSON.stringify([storageId, repoId]);
        if (!this.imported.has(rosterScope)) {
            this.imported.add(rosterScope);
            const files = [legacyPullRequestCoworkerRosterPaths(this.dataDir, workspaceId, repoId, scope).filePath];
            if (originScoped) {
                for (const legacy of resolvePullRequestLegacyScopes(workspaceId, repoId, scope)) {
                    files.push(legacyPullRequestCoworkerRosterPaths(this.dataDir, legacy.workspaceId, legacy.repoId).filePath);
                }
            }
            this.importLegacyFiles(rosterScope, [...new Set(files)]);
        }
        return rosterScope;
    }

    /**
     * Merge readable legacy files into the scope (newest `addedAt` per
     * coworker wins), then delete those files. Unreadable files stay.
     */
    private importLegacyFiles(rosterScope: string, files: string[]): void {
        const legacy = files.flatMap(file => {
            const entries = fs.existsSync(file) ? readLegacyFile(file) : undefined;
            return entries ? [{ file, entries }] : [];
        });
        if (legacy.length === 0) return;
        this.docs.transaction(() => {
            for (const { entries } of legacy) {
                for (const entry of entries) {
                    const key = pullRequestCoworkerRosterEntryKey(entry);
                    const current = this.docs.get(rosterScope, key);
                    if (!current || entry.addedAt > current.addedAt) this.docs.put(rosterScope, key, entry);
                }
            }
        });
        for (const { file } of legacy) fs.rmSync(file, { force: true });
    }
}
