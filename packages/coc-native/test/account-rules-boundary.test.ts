/** The account rules answer through the addon what the TypeScript they replaced did. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as rules from '../src';
import { loadNativeAccountRules } from '../src';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Op = any;
const golden = (JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/accounts/golden.json'), 'utf8')) as Array<{ op: Op; value: unknown }>)
    // The changes write the file; the crate's own golden test covers them.
    .filter(({ op }) => !['save', 'remove', 'setDefault', 'setRules', 'setBinding', 'setNeedsSignIn'].includes(op.op));

const run: Record<string, (op: Op) => unknown> = {
    list: op => rules.listConnectedAccounts(op.file),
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
    it('changes the account list on disk, one change after the other', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-change-'));
        try {
            const account = { id: 'a', provider: 'github', host: 'github.com', login: 'me', displayName: 'Me', source: 'pat', addedAt: 'then' } as const;
            await rules.openAccounts(dir);
            await rules.changeAccounts(dir, 'save', { account });
            // A refresh clears what the account no longer has and keeps when it was added.
            expect(await rules.changeAccounts(dir, 'save', { account: { ...account, displayName: undefined, addedAt: 'now' } }))
                .toEqual({ id: 'a', provider: 'github', host: 'github.com', login: 'me', source: 'pat', addedAt: 'then' });
            expect(await rules.changeAccounts(dir, 'setRules', { rules: [{ pattern: ' ', login: 'me' }] })).toEqual([' ']);
            expect(await rules.changeAccounts(dir, 'setRules', { rules: [{ pattern: 'github.com/acme/*', login: 'me' }] })).toEqual([]);
            expect(await rules.changeAccounts(dir, 'setBinding', { scope: 'repo', key: 'r', host: 'GitHub.com', login: 'me' })).toBeNull();
            expect(await rules.changeAccounts(dir, 'remove', { id: 'none' })).toBe(false);
            expect(rules.parseAccountsFile({ text: fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8') })).toMatchObject({
                accounts: [{ id: 'a' }], defaults: { 'github.com': 'me' },
                rules: [{ pattern: 'github.com/acme', login: 'me' }], bindings: [{ key: 'r', host: 'github.com' }],
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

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
