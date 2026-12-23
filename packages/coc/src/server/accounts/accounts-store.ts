/**
 * `<dataDir>/accounts.json` (account metadata, defaults, rules, bindings) and
 * the GitHub tokens by account id (`github-tokens.ts`).
 * Azure DevOps tokens are never written: the Azure CLI cache keeps them.
 *
 * Only a missing file means "no accounts". While it is damaged every read and
 * change throws `AccountsFileError`, and the file is left as it is.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { emptyAccountsFile, GitHubTokenError, parseAccountsFile, type AccountsChange, type AccountsFile, type GitHubTokenStore } from '@plusplusoneplusplus/coc-native';
import { openGitHubTokenStore } from './github-tokens';

const ACCOUNTS_FILE = 'accounts.json';

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await fs.rename(tmp, filePath);
}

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
 * Call `listener` after every write to `dataDir`'s accounts (in this process),
 * and when the file is first found damaged or repaired. Returns an unsubscribe.
 */
export function onAccountsChanged(dataDir: string, listener: () => void): () => void {
    const key = path.resolve(dataDir);
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key)!.add(listener);
    return () => { listeners.get(key)?.delete(listener); };
}

export class AccountsStore {
    /** Serializes read-modify-write cycles within this process. */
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
        for (const listener of listeners.get(path.resolve(this.dataDir)) ?? []) {
            try { listener(); } catch { /* a listener never fails a read or write */ }
        }
    }

    /** Writes the file `change` answers with and gives back its result. */
    update<T>(change: (file: AccountsFile) => AccountsChange<T>): Promise<T> {
        const run = this.queue.then(async () => {
            const { file, result } = change(await this.read());
            await writeJsonAtomic(path.join(this.dataDir, ACCOUNTS_FILE), file);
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
