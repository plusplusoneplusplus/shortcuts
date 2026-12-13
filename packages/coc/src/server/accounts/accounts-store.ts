/**
 * `<dataDir>/accounts.json` (account metadata, defaults, rules, bindings) and
 * `<dataDir>/accounts-secrets.json` (GitHub tokens by account id, mode 0600).
 * Azure DevOps tokens are never written: the Azure CLI cache keeps them.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { emptyAccountsFile, type AccountsFile } from '@plusplusoneplusplus/coc-git-providers';

const ACCOUNTS_FILE = 'accounts.json';
const SECRETS_FILE = 'accounts-secrets.json';

type Secrets = Record<string, string>;

async function readJson<T>(filePath: string): Promise<T | undefined> {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
    } catch {
        return undefined;
    }
}

async function writeJsonAtomic(filePath: string, value: unknown, mode?: number): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode });
    if (mode !== undefined) await fs.chmod(tmp, mode).catch(() => { /* Windows ignores modes */ });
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

    constructor(private readonly dataDir: string) {}

    read(): Promise<AccountsFile> {
        return readJson<AccountsFile>(path.join(this.dataDir, ACCOUNTS_FILE)).then(normalize);
    }

    update<T>(change: (file: AccountsFile, secrets: Secrets) => T): Promise<T> {
        const run = this.queue.then(async () => {
            const file = await this.read();
            const secrets = (await readJson<Secrets>(path.join(this.dataDir, SECRETS_FILE))) ?? {};
            const before = JSON.stringify(secrets);
            const result = change(file, secrets);
            await writeJsonAtomic(path.join(this.dataDir, ACCOUNTS_FILE), file);
            if (JSON.stringify(secrets) !== before) {
                await writeJsonAtomic(path.join(this.dataDir, SECRETS_FILE), secrets, 0o600);
            }
            for (const listener of listeners.get(path.resolve(this.dataDir)) ?? []) {
                try { listener(); } catch { /* a listener never fails a write */ }
            }
            return result;
        });
        this.queue = run.catch(() => undefined);
        return run;
    }

    async secret(accountId: string): Promise<string | undefined> {
        const secrets = await readJson<Secrets>(path.join(this.dataDir, SECRETS_FILE));
        const value = secrets?.[accountId];
        return typeof value === 'string' && value ? value : undefined;
    }
}
