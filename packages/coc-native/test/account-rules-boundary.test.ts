/** The account rules answer through the addon what the TypeScript they replaced did. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as rules from '../src';
import { loadNativeAccountRules } from '../src';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Op = any;
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/accounts/golden.json'), 'utf8')) as Array<{ op: Op; value: unknown }>;

const run: Record<string, (op: Op) => unknown> = {
    list: op => rules.listConnectedAccounts(op.file),
    save: op => rules.saveConnectedAccount(op.file, { ...op.account, ...Object.fromEntries(op.cleared.map((key: string) => [key, undefined])) }),
    remove: op => rules.removeConnectedAccount(op.file, op.id),
    setDefault: op => rules.setDefaultAccount(op.file, op.id),
    setRules: op => rules.normalizeAccountRules(op.rules),
    setBinding: op => rules.setAccountBinding(op.file, { scope: op.scope, key: op.key, host: op.host, login: op.login }),
    setNeedsSignIn: op => rules.setAccountNeedsSignIn(op.file, op.id, op.value),
    githubAccount: op => rules.findGitHubAccount(op.file, op.host, op.login),
    azureAccount: op => rules.findAzureCliAccount(op.accounts, op.upn, op.tenant),
    newAzureAccount: op => rules.signedInAzureCliAccount(op.before, op.after),
    githubRepo: op => rules.githubRepoOfRemote(op.remoteUrl, op.host),
    headerKey: op => rules.gitExtraHeaderKey(op.remoteUrl),
    credentialRequest: op => rules.parseCredentialRequest(op.text),
    credentialRemote: op => rules.credentialRequestRemote(op.request),
    helperEnv: op => rules.gitCredentialHelperEnv(op.hosts, op.helper, op.count),
    tokenAccess: op => rules.describeGitHubToken(`${op.prefix}X`, op.scopes, op.repos),
    kustoIdentity: op => rules.checkKustoIdentity(op.azureCli),
    kustoCluster: op => rules.checkKustoCluster(op.clusterUrl),
    kustoResource: op => rules.checkKustoScopes(op.scopes),
};

describe('account rules', () => {
    it('match the TypeScript they replaced', () => {
        for (const { op, value } of golden) expect(JSON.stringify(run[op.op](op) ?? null), JSON.stringify(op)).toBe(JSON.stringify(value));
    });

    it('pass a GitHub token to the addon as its public prefix only', () => {
        const spy = vi.spyOn(loadNativeAccountRules(), 'accountsRun');
        try {
            for (const token of ['ghp_SECRETsecret', 'github_pat_SECRET_secret', 'secretsecret']) rules.describeGitHubToken(token, [], []);
            expect(spy.mock.calls.flat().map(text => (JSON.parse(text) as { prefix: string }).prefix)).toEqual(['ghp_', 'github_pat_', '']);
        } finally {
            spy.mockRestore();
        }
    });
});
