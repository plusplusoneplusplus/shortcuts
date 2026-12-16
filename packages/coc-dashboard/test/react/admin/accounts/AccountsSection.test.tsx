import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsSection } from '../../../../src/react/admin/accounts/AccountsSection';
import { rpcError, rpcFetch } from '../../../helpers/rpc-fetch';

/** SettingService's account calls, answered by the handlers a test routes (keyed `Method` or `CreateAccount:<source>`). */
const mocks = vi.hoisted(() => ({
    handlers: {} as Record<string, (body: any) => unknown>,
    requests: [] as Array<{ method: string; body: any }>,
}));
const fetch = rpcFetch(Object.fromEntries(
    ['ListAccounts', 'CreateAccount', 'CheckAccountAccess', 'GetAccountSignIn', 'DeleteAccountSignIn', 'UpdateAccount', 'DeleteAccount', 'UpdateSettings'].map(method => [
        `SettingService/${method}`,
        (body: any) => {
            const key = method === 'CreateAccount' ? `CreateAccount:${Object.keys(body)[0]}` : method === 'ListAccounts' && body.azureCli ? 'ListAccounts:azureCli' : method;
            mocks.requests.push({ method: key, body });
            const handler = mocks.handlers[key];
            if (!handler) {throw new Error(`unexpected ${key}`);}
            return handler(body);
        },
    ]),
));
// Stable like the real admin target, so effects keyed on it run once.
const server = { client: { options: { baseUrl: '', apiBasePath: '/api', fetch } } };
vi.mock('../../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => server,
}));

const me = { id: 'github:github.com:me', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', login: 'me', source: 'ACCOUNT_SOURCE_PAT', isDefault: true };
const work = { id: 'github:github.com:work', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', login: 'work', source: 'ACCOUNT_SOURCE_OAUTH', isDefault: false, needsSignIn: true };
const state = (over: object = {}) => ({ accounts: [me, work], rules: [], bindings: [], githubSignIn: true, ...over });
const waiting = { id: 's1', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', state: 'ACCOUNT_SIGN_IN_STATE_WAITING', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' };

function route(handlers: Record<string, (body?: any) => unknown>) {
    mocks.handlers = handlers;
}
const requested = (method: string) => mocks.requests.filter(r => r.method === method).map(r => r.body);

describe('AccountsSection', () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    beforeEach(() => { mocks.handlers = {}; mocks.requests.length = 0; onError.mockReset(); onSuccess.mockReset(); });

    it('lists accounts with default and needs-sign-in badges, and makes one default', async () => {
        route({
            ListAccounts: () => (requested('UpdateAccount').length ? state({ accounts: [{ ...me, isDefault: false }, { ...work, isDefault: true }] }) : state()),
            UpdateAccount: () => ({}),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('account-row-me');
        expect(screen.getByTestId('account-row-me').textContent).toContain('Default');
        expect(screen.getByTestId('account-row-work').textContent).toContain('Needs sign-in');
        await act(async () => { fireEvent.click(screen.getByTestId('account-make-default')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('work is now the default for github.com'));
        expect(screen.getByTestId('account-row-work').textContent).toContain('Default');
    });

    it('signs in with the GitHub device flow and shows the code until approval', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let polls = 0;
        route({
            ListAccounts: () => state({ accounts: [] }),
            'CreateAccount:githubSignIn': () => ({ signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } }),
            GetAccountSignIn: () => (++polls < 2
                ? { signIn: { ...waiting, expiresAt: String(Date.now() + 600_000) } }
                : { signIn: { id: 's1', provider: 'ACCOUNT_PROVIDER_GITHUB', host: 'github.com', state: 'ACCOUNT_SIGN_IN_STATE_DONE', account: work } }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-github-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('github-sign-in')); });
        expect(screen.getByTestId('device-code').textContent).toBe('ABCD-1234');
        expect(screen.getByTestId('device-code-link').getAttribute('href')).toBe('https://github.com/login/device');
        await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Signed in as work'));
        expect(screen.queryByTestId('device-code-panel')).toBeNull();
        vi.useRealTimers();
    });

    it('explains when GitHub sign-in is not set up and adds a token instead', async () => {
        route({
            ListAccounts: () => state({ accounts: [], githubSignIn: false }),
            'CreateAccount:githubToken': () => ({ account: me }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('github-sign-in-unavailable');
        expect((screen.getByTestId('github-sign-in') as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByTestId('github-add-token'));
        fireEvent.change(screen.getByTestId('github-account-token-input'), { target: { value: 'ghp_x' } });
        await act(async () => { fireEvent.click(screen.getByTestId('github-account-token-save')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Added me'));
        expect(requested('CreateAccount:githubToken')).toEqual([{ githubToken: { token: 'ghp_x' } }]);
    });

    it('shows what an added token can do, with warnings and per-repo push state', async () => {
        route({
            ListAccounts: () => state({ accounts: [] }),
            'CreateAccount:githubToken': () => ({
                account: me,
                access: {
                    tokenKind: 'fine-grained', perRepository: true, warnings: ['This token cannot push to acme/app.'],
                    repos: [{ repo: 'acme/app', push: 'TOKEN_PUSH_STATE_READ_ONLY' }, { repo: 'acme/lib', push: 'TOKEN_PUSH_STATE_CAN_PUSH' }],
                },
            }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        fireEvent.click(await screen.findByTestId('github-add-token'));
        fireEvent.change(screen.getByTestId('github-account-token-input'), { target: { value: 'github_pat_x' } });
        await act(async () => { fireEvent.click(screen.getByTestId('github-account-token-save')); });
        const panel = await screen.findByTestId('github-token-access');
        expect(screen.getByTestId('github-token-access-kind').textContent).toContain('per repository');
        expect(screen.getByTestId('github-token-access-repos').textContent).toContain('acme/app: read-only');
        expect(screen.getByTestId('github-token-access-repos').textContent).toContain('acme/lib: can push');
        expect(panel.textContent).toContain('This token cannot push to acme/app.');
        expect(onError).not.toHaveBeenCalled();
    });

    it('checks a connected account on click only and shows what its token can do', async () => {
        let answer: (value: unknown) => void = () => undefined;
        route({
            ListAccounts: () => state(),
            CheckAccountAccess: () => new Promise(resolve => { answer = resolve; }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('account-row-me');
        expect(requested('CheckAccountAccess')).toEqual([]);
        const button = within(screen.getByTestId('account-row-me')).getByTestId('account-check-access');
        fireEvent.click(button);
        await waitFor(() => expect(button.textContent).toBe('Checking…'));
        expect(requested('CheckAccountAccess')).toEqual([{ id: me.id }]);
        await act(async () => { answer({ access: { tokenKind: 'classic', scopes: ['public_repo'], warnings: ['This classic token has no `repo` scope.'] } }); });
        expect((await screen.findByTestId('github-token-access')).textContent).toContain('(me)');
        expect(screen.getByTestId('github-token-access-warning').textContent).toContain('no `repo` scope');
        expect(button.textContent).toBe('Check access');
    });

    it('shows the usual error line when the check fails', async () => {
        route({
            ListAccounts: () => state(),
            CheckAccountAccess: () => { throw rpcError('failed_precondition', 'GitHub no longer accepts this token. Add a new one.'); },
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('account-row-me');
        await act(async () => { fireEvent.click(within(screen.getByTestId('account-row-me')).getByTestId('account-check-access')); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith('GitHub no longer accepts this token. Add a new one.'));
        expect(screen.queryByTestId('github-token-access')).toBeNull();
    });

    it('offers the old token as a click-import and shows its scopes', async () => {
        let imported = false;
        route({
            ListAccounts: () => state({ accounts: imported ? [me] : [], legacyGithubToken: !imported }),
            'CreateAccount:githubLegacyImport': () => {
                imported = true;
                return { account: me, access: { tokenKind: 'classic', scopes: ['public_repo'], warnings: ['This classic token has no `repo` scope.'] } };
            },
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        expect(requested('CreateAccount:githubLegacyImport')).toEqual([]);
        const importButton = await screen.findByTestId('github-import-legacy');
        await act(async () => { fireEvent.click(importButton); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Imported the old GitHub token as me'));
        expect(screen.getByTestId('github-token-access-kind').textContent).toContain('public_repo');
        expect(screen.getByTestId('github-token-access-warning').textContent).toContain('no `repo` scope');
        await waitFor(() => expect(screen.queryByTestId('github-legacy-token')).toBeNull());
    });

    it('renders empty cards when the server returns a partial state', async () => {
        route({ ListAccounts: () => ({}) });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        expect(await screen.findByTestId('accounts-github-empty')).toBeTruthy();
    });

    it('imports GitHub CLI sign-ins and reports the ones it could not use', async () => {
        let listed = 0;
        route({
            ListAccounts: () => (listed++ ? state({ accounts: [{ ...me, source: 'ACCOUNT_SOURCE_GH_CLI' }] }) : state({ accounts: [], githubSignIn: false })),
            'CreateAccount:githubCliImport': () => ({ imported: [{ ...me, source: 'ACCOUNT_SOURCE_GH_CLI' }], failed: [{ host: 'github.com', login: 'old', error: 'GitHub rejected the token.' }] }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('github-sign-in-unavailable');
        await act(async () => { fireEvent.click(screen.getByTestId('github-import-gh-cli')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Imported me from the GitHub CLI'));
        expect(onError).toHaveBeenCalledWith('old (github.com): GitHub rejected the token.');
        expect((await screen.findByTestId('account-row-me')).textContent).toContain('Imported from GitHub CLI');
    });

    it('says when there are no GitHub CLI sign-ins to import', async () => {
        route({
            ListAccounts: () => state({ accounts: [] }),
            'CreateAccount:githubCliImport': () => ({}),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-github-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('github-import-gh-cli')); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringMatching(/No GitHub CLI sign-ins found/)));
        expect(onSuccess).not.toHaveBeenCalled();
    });

    it('connects an Azure CLI account', async () => {
        route({
            ListAccounts: () => state({ accounts: [] }),
            'ListAccounts:azureCli': () => ({ azureCliAccounts: [{ upn: 'a@contoso.test', tenant: 't', subscription: 's', isActive: true }] }),
            'CreateAccount:azureCli': () => ({ account: { id: 'ado:dev.azure.com:a@contoso.test:t', provider: 'ACCOUNT_PROVIDER_ADO', host: 'dev.azure.com', login: 'a@contoso.test', source: 'ACCOUNT_SOURCE_AZURE_CLI' } }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-ado-empty');
        await act(async () => { fireEvent.click(screen.getByTestId('azure-cli-list')); });
        await act(async () => { fireEvent.click(screen.getByTestId('azure-cli-account-add')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Connected a@contoso.test'));
        expect(requested('CreateAccount:azureCli')).toEqual([{ azureCli: { upn: 'a@contoso.test', tenant: 't' } }]);
    });

    it('pads the button rows and hints like the rows of the card, on every width', async () => {
        route({ ListAccounts: () => state({ accounts: [], githubSignIn: false }) });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('github-sign-in-unavailable');
        for (const element of [
            screen.getByTestId('accounts-github-empty'), screen.getByTestId('accounts-ado-empty'),
            screen.getByTestId('github-sign-in').parentElement!, screen.getByTestId('azure-cli-list').parentElement!,
        ]) {expect(element.classList).toContain('ar-card-pad');}
        const css = readFileSync(resolve(__dirname, '../../../../src/react/admin/admin-redesign.css'), 'utf-8');
        expect(css).toMatch(/\.ar-card-pad \{\s*padding-left: 20px;\s*padding-right: 20px;/);
        expect(css).not.toMatch(/@media[^{]*\{[^@]*\.ar-card-pad/);
    });

    it('edits and saves owner rules, blocking invalid patterns', async () => {
        route({
            ListAccounts: () => state({ rules: requested('UpdateSettings').at(-1)?.values['accounts.rules'] ?? [] }),
            UpdateSettings: body => ({ values: body.values }),
        });
        render(<AccountsSection onError={onError} onSuccess={onSuccess} />);
        await screen.findByTestId('accounts-rules-card');
        fireEvent.click(screen.getByTestId('account-rule-add'));
        fireEvent.change(screen.getByTestId('account-rule-pattern'), { target: { value: 'a/b/c' } });
        expect(screen.getByRole('alert').textContent).toContain('host/owner');
        fireEvent.change(screen.getByTestId('account-rule-pattern'), { target: { value: 'github.com/microsoft' } });
        fireEvent.change(screen.getByTestId('account-rule-login'), { target: { value: 'work' } });
        await act(async () => { fireEvent.click(screen.getByText('Save')); });
        await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('Account rules saved'));
        expect(requested('UpdateSettings')).toEqual([{
            scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'accounts.rules': [{ pattern: 'github.com/microsoft', login: 'work' }] },
        }]);
    });
});
