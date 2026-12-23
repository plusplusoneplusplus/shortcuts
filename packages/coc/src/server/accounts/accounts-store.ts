/**
 * `<dataDir>/accounts.json` (account metadata, defaults, rules, bindings) and
 * the GitHub tokens by account id (`github-tokens.ts`).
 * Azure DevOps tokens are never written: the Azure CLI cache keeps them.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { emptyAccountsFile, GitHubTokenError, type AccountsChange, type AccountsFile, type GitHubTokenStore } from '@plusplusoneplusplus/coc-native';
import { openGitHubTokenStore } from './github-tokens';

const ACCOUNTS_FILE = 'accounts.json';

async function readJson<T>(filePath: string): Promise<T | undefined> {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
    } catch {
        return undefined;
    }
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await fs.rename(tmp, filePath);
}

function normalize(file: Partial<AccountsFile> | undefined): AccountsFile {
    const empty = emptyAccountsFile();
    if (!file || typeof file !== 'object') return empty;
    return {
        version: 1,
        accounts: Array.isArray(file.accounts) ? file.accounts : [],
        defaults: file.defaults && typeof file.defaults === 'object' ? file.defaults : {},
        rules: Array.isArray(file.rules) ? file.rules : [],
        bindings: Array.isArray(file.bindings) ? file.bindings : [],
    };
}

const listeners = new Map<string, Set<() => void>>();

/** Call `listener` after every write to `dataDir`'s accounts (in this process). Returns an unsubscribe. */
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

    constructor(private readonly dataDir: string) {}

    get tokens(): GitHubTokenStore {
        return this.tokenStore ??= openGitHubTokenStore(this.dataDir);
    }

    read(): Promise<AccountsFile> {
        return readJson<AccountsFile>(path.join(this.dataDir, ACCOUNTS_FILE)).then(normalize);
    }

    /** Writes the file `change` answers with and gives back its result. */
    update<T>(change: (file: AccountsFile) => AccountsChange<T>): Promise<T> {
        const run = this.queue.then(async () => {
            const { file, result } = change(await this.read());
            await writeJsonAtomic(path.join(this.dataDir, ACCOUNTS_FILE), file);
            for (const listener of listeners.get(path.resolve(this.dataDir)) ?? []) {
                try { listener(); } catch { /* a listener never fails a write */ }
            }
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
