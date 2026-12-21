/**
 * Reusable environments: named setups saved on this server and picked by
 * projects (`group.json` `environmentId`) and sandboxes (`environmentId` on the
 * create request).
 *
 * `<dataDir>/environments.json` holds names, per-repo setup and plain
 * variables. Secret values live in `<dataDir>/environments-secrets.json`
 * (mode 0600) and never leave the server: reads return secret names only.
 * Each server keeps its own environments, so secrets never cross machines.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { sandboxParseRepoUrl as parseSandboxRepoUrl, sandboxRepoKeyOf as repoKey } from '@plusplusoneplusplus/coc-native';

const ENVIRONMENTS_FILE = 'environments.json';
const SECRETS_FILE = 'environments-secrets.json';

export const MAX_ENVIRONMENT_NAME = 80;
export const MAX_SETUP_COMMAND = 2000;
export const MAX_VARIABLES = 100;
export const MAX_VARIABLE_VALUE = 8192;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** How a fresh checkout of one repo is prepared. */
export interface EnvironmentRepoSetup {
    command?: string;
    /** Ignored files to copy from the project's own folder (local sandboxes only). */
    copy?: string[];
}

export interface EnvironmentRecord {
    id: string;
    name: string;
    /** Keyed by normalized repo URL (`host/owner/repo`, see {@link environmentRepoKey}). */
    repos: Record<string, EnvironmentRepoSetup>;
    /** Plain variables, set for setup commands and for the agent and its commands. */
    variables: Record<string, string>;
    /** Names of the secrets; values are write-only. */
    secretNames: string[];
    createdAt: string;
    updatedAt: string;
}

/** A partial update. `null` removes a repo, variable or secret. */
export interface EnvironmentUpdate {
    name?: string;
    repos?: Record<string, EnvironmentRepoSetup | null>;
    variables?: Record<string, string | null>;
    secrets?: Record<string, string | null>;
}

export class EnvironmentError extends Error {
    constructor(public readonly status: 400 | 404 | 409, message: string) {
        super(message);
    }
}

interface EnvironmentsFile {
    version: 1;
    environments: EnvironmentRecord[];
}

type SecretsFile = Record<string, Record<string, string>>;

/** The sandbox manager's key for a repo URL (host/owner/repo); the trimmed input when it doesn't parse. */
export function environmentRepoKey(url: string): string {
    const parsed = parseSandboxRepoUrl(url);
    return parsed.ok ? repoKey(parsed.value) : url.trim();
}

async function readJson<T>(filePath: string): Promise<T | undefined> {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
    } catch {
        return undefined;
    }
}

async function writeJsonAtomic(filePath: string, value: unknown, mode?: number): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode });
    if (mode !== undefined) await fs.chmod(tmp, mode).catch(() => { /* Windows ignores modes */ });
    await fs.rename(tmp, filePath);
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanName(value: unknown): string {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) throw new EnvironmentError(400, 'name is required');
    if (name.length > MAX_ENVIRONMENT_NAME) throw new EnvironmentError(400, `name is longer than ${MAX_ENVIRONMENT_NAME} characters`);
    return name;
}

function cleanVariableName(name: string, what: string): string {
    if (!VARIABLE_NAME.test(name)) throw new EnvironmentError(400, `${what} name '${name}' must be letters, digits and _ and not start with a digit`);
    return name;
}

function cleanValue(value: unknown, name: string): string {
    if (typeof value !== 'string') throw new EnvironmentError(400, `${name} must be a string`);
    if (value.length > MAX_VARIABLE_VALUE) throw new EnvironmentError(400, `${name} is longer than ${MAX_VARIABLE_VALUE} characters`);
    return value;
}

function cleanRepoSetup(value: unknown, key: string): EnvironmentRepoSetup | undefined {
    if (!isObject(value)) throw new EnvironmentError(400, `repos['${key}'] must be an object`);
    const command = value.command === undefined ? '' : typeof value.command === 'string' ? value.command.trim() : null;
    if (command === null) throw new EnvironmentError(400, `repos['${key}'].command must be a string`);
    if (command.length > MAX_SETUP_COMMAND) throw new EnvironmentError(400, `repos['${key}'].command is longer than ${MAX_SETUP_COMMAND} characters`);
    let copy: string[] = [];
    if (value.copy !== undefined) {
        if (!Array.isArray(value.copy) || value.copy.some(entry => typeof entry !== 'string')) {
            throw new EnvironmentError(400, `repos['${key}'].copy must be a list of patterns`);
        }
        copy = (value.copy as string[]).map(entry => entry.trim()).filter(Boolean).slice(0, 50);
    }
    if (!command && copy.length === 0) return undefined;
    return { ...(command ? { command } : {}), ...(copy.length ? { copy } : {}) };
}

function normalizeRecord(raw: unknown): EnvironmentRecord | undefined {
    if (!isObject(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') return undefined;
    const repos: Record<string, EnvironmentRepoSetup> = {};
    if (isObject(raw.repos)) {
        for (const [key, entry] of Object.entries(raw.repos)) {
            try {
                const setup = cleanRepoSetup(entry, key);
                if (setup) repos[key] = setup;
            } catch { /* drop a bad entry */ }
        }
    }
    const variables: Record<string, string> = {};
    if (isObject(raw.variables)) {
        for (const [key, value] of Object.entries(raw.variables)) {
            if (VARIABLE_NAME.test(key) && typeof value === 'string') variables[key] = value;
        }
    }
    const secretNames = Array.isArray(raw.secretNames)
        ? [...new Set(raw.secretNames.filter((name): name is string => typeof name === 'string' && VARIABLE_NAME.test(name)))]
        : [];
    const now = new Date(0).toISOString();
    return {
        id: raw.id,
        name: raw.name,
        repos,
        variables,
        secretNames,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
    };
}

export class EnvironmentStore {
    /** Serializes read-modify-write cycles within this process. */
    private queue: Promise<unknown> = Promise.resolve();
    private readonly now: () => string;

    constructor(private readonly dataDir: string, options: { now?: () => string } = {}) {
        this.now = options.now ?? (() => new Date().toISOString());
    }

    async list(): Promise<EnvironmentRecord[]> {
        const file = await readJson<EnvironmentsFile>(path.join(this.dataDir, ENVIRONMENTS_FILE));
        const records = Array.isArray(file?.environments) ? file.environments.map(normalizeRecord).filter((r): r is EnvironmentRecord => !!r) : [];
        return records.sort((a, b) => a.name.localeCompare(b.name));
    }

    async get(id: string): Promise<EnvironmentRecord | undefined> {
        return (await this.list()).find(record => record.id === id);
    }

    async create(input: EnvironmentUpdate & { name: string }): Promise<EnvironmentRecord> {
        const name = cleanName(input.name);
        return this.mutate(async (records, secrets) => {
            const at = this.now();
            const record: EnvironmentRecord = {
                id: `env_${randomBytes(6).toString('hex')}`,
                name, repos: {}, variables: {}, secretNames: [], createdAt: at, updatedAt: at,
            };
            applyUpdate(record, secrets, { ...input, name });
            records.push(record);
            return record;
        });
    }

    async update(id: string, update: EnvironmentUpdate): Promise<EnvironmentRecord> {
        return this.mutate(async (records, secrets) => {
            const record = records.find(r => r.id === id);
            if (!record) throw new EnvironmentError(404, 'Environment not found');
            applyUpdate(record, secrets, update);
            record.updatedAt = this.now();
            return record;
        });
    }

    async remove(id: string): Promise<boolean> {
        return this.mutate(async (records, secrets) => {
            const index = records.findIndex(r => r.id === id);
            if (index < 0) return false;
            records.splice(index, 1);
            delete secrets[id];
            return true;
        });
    }

    /** Setup for one repo URL, if the environment has any. */
    async repoSetup(id: string, url: string): Promise<EnvironmentRepoSetup | undefined> {
        return (await this.get(id))?.repos[environmentRepoKey(url)];
    }

    /**
     * Variables and secret values to set for processes in this environment.
     * Secrets win over plain variables of the same name. Undefined when the
     * environment does not exist.
     */
    async processEnv(id: string): Promise<Record<string, string> | undefined> {
        const record = await this.get(id);
        if (!record) return undefined;
        const secrets = (await readJson<SecretsFile>(path.join(this.dataDir, SECRETS_FILE)))?.[id] ?? {};
        const env: Record<string, string> = { ...record.variables };
        for (const name of record.secretNames) {
            if (typeof secrets[name] === 'string') env[name] = secrets[name];
        }
        return env;
    }

    private mutate<T>(change: (records: EnvironmentRecord[], secrets: SecretsFile) => Promise<T>): Promise<T> {
        const run = this.queue.then(async () => {
            const records = await this.list();
            const secretsPath = path.join(this.dataDir, SECRETS_FILE);
            const secrets = (await readJson<SecretsFile>(secretsPath)) ?? {};
            const before = JSON.stringify(secrets);
            const result = await change(records, secrets);
            const file: EnvironmentsFile = { version: 1, environments: records };
            await writeJsonAtomic(path.join(this.dataDir, ENVIRONMENTS_FILE), file);
            if (JSON.stringify(secrets) !== before) await writeJsonAtomic(secretsPath, secrets, 0o600);
            return result;
        });
        this.queue = run.catch(() => undefined);
        return run;
    }
}

function applyUpdate(record: EnvironmentRecord, secrets: SecretsFile, update: EnvironmentUpdate): void {
    if (update.name !== undefined) record.name = cleanName(update.name);
    if (update.repos !== undefined) {
        if (!isObject(update.repos)) throw new EnvironmentError(400, 'repos must be an object');
        for (const [url, entry] of Object.entries(update.repos)) {
            const key = environmentRepoKey(url);
            const setup = entry === null ? undefined : cleanRepoSetup(entry, url);
            if (setup) record.repos[key] = setup;
            else delete record.repos[key];
        }
    }
    if (update.variables !== undefined) {
        if (!isObject(update.variables)) throw new EnvironmentError(400, 'variables must be an object');
        for (const [name, value] of Object.entries(update.variables)) {
            cleanVariableName(name, 'Variable');
            if (value === null) delete record.variables[name];
            else record.variables[name] = cleanValue(value, name);
        }
    }
    if (update.secrets !== undefined) {
        if (!isObject(update.secrets)) throw new EnvironmentError(400, 'secrets must be an object');
        const values = secrets[record.id] ?? {};
        for (const [name, value] of Object.entries(update.secrets)) {
            cleanVariableName(name, 'Secret');
            if (value === null) delete values[name];
            else values[name] = cleanValue(value, name);
        }
        secrets[record.id] = values;
        record.secretNames = Object.keys(values).sort();
        if (record.secretNames.length === 0) delete secrets[record.id];
    }
    if (Object.keys(record.variables).length + record.secretNames.length > MAX_VARIABLES) {
        throw new EnvironmentError(400, `An environment holds at most ${MAX_VARIABLES} variables and secrets`);
    }
}
