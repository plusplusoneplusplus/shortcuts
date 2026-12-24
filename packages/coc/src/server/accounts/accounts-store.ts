/**
 * `<dataDir>/accounts.json` (account metadata, defaults, rules, bindings) and
 * the GitHub tokens by account id (`github-tokens.ts`).
 * Azure DevOps tokens are never written: the Azure CLI cache keeps them.
 *
 * Only a missing file means "no accounts". While it is damaged every read and
 * change throws `AccountsFileError`, and the file is left as it is.
 *
 * Changes run in the `accounts` store's owner (this process or coc-server); every
 * process reads the file itself.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { changeAccounts, emptyAccountsFile, GitHubTokenError, openAccounts, parseAccountsFile, type AccountsChanges, type AccountsFile, type GitHubTokenStore } from '@plusplusoneplusplus/coc-native';
import { openGitHubTokenStore } from './github-tokens';

const ACCOUNTS_FILE = 'accounts.json';

async function readAccountsFile(filePath: string): Promise<AccountsFile> {
    let text: string;
    try {
        text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        return code === 'ENOENT' ? emptyAccountsFile() : parseAccountsFile({ unreadable: code ?? 'unknown error' });
    }
    return parseAccountsFile({ text });
}

const listeners = new Map<string, Set<() => void>>();

/**
 * Call `listener` after every change to `dataDir`'s accounts,
 * and when the file is first found damaged or repaired. Returns an unsubscribe.
 */
export function onAccountsChanged(dataDir: string, listener: () => void): () => void {
    const key = path.resolve(dataDir);
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key)!.add(listener);
    return () => { listeners.get(key)?.delete(listener); };
}

/** Run `dataDir`'s listeners: also for a change coc-server made. */
export function notifyAccountsChanged(dataDir: string): void {
    for (const listener of listeners.get(path.resolve(dataDir)) ?? []) {
        try { listener(); } catch { /* a listener never fails a read or write */ }
    }
}

export class AccountsStore {
    /** Runs this process's changes in the order they were made. */
    private queue: Promise<unknown> = Promise.resolve();

    private tokenStore?: GitHubTokenStore;

    /** Whether the last read failed. */
    private damaged = false;

    constructor(private readonly dataDir: string) {}

    get tokens(): GitHubTokenStore {
        return this.tokenStore ??= openGitHubTokenStore(this.dataDir);
    }

    async read(): Promise<AccountsFile> {
        try {
            const file = await readAccountsFile(path.join(this.dataDir, ACCOUNTS_FILE));
            this.setDamaged(false);
            return file;
        } catch (error) {
            this.setDamaged(true);
            throw error;
        }
    }

    private setDamaged(damaged: boolean): void {
        if (this.damaged === damaged) return;
        this.damaged = damaged;
        this.notify();
    }

    private notify(): void {
        notifyAccountsChanged(this.dataDir);
    }

    /** Tell coc-server the data dir, when it owns the account list. Called once at start. */
    open(): Promise<void> {
        return openAccounts(path.resolve(this.dataDir));
    }

    /** Runs one change on the account list and gives back its result. */
    change<K extends keyof AccountsChanges>(op: K, input: AccountsChanges[K]['input']): Promise<AccountsChanges[K]['result']> {
        const run = this.queue.then(async () => {
            await this.read(); // a damaged file fails here, with its own error
            const result = await changeAccounts(path.resolve(this.dataDir), op, input);
            this.notify();
            return result;
        });
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** The account's token, renewed when due. `undefined` when there is none, or it ended and only signing in again helps. */
    async secret(accountId: string): Promise<string | undefined> {
        try {
            return (await this.tokens.token(accountId)).token;
        } catch (error) {
            if (error instanceof GitHubTokenError && (error.code === 'LoginRequired' || error.code === 'InteractionRequired')) return undefined;
            throw error;
        }
    }
}
