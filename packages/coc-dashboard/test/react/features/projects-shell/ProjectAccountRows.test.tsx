import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const request = vi.fn();
    return { request, client: { request: (...args: unknown[]) => request(...args) }, baseUrls: [] as Array<string | undefined> };
});
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/api/cocClient')>(),
    getCocClientFor: (baseUrl?: string) => { mocks.baseUrls.push(baseUrl); return mocks.client; },
}));

import { ProjectAccountRows } from '../../../../src/react/features/projects-shell/ProjectAccountRows';

const accounts = [
    { id: 'g1', provider: 'github', host: 'github.com', login: 'me', source: 'pat', isDefault: true },
    { id: 'g2', provider: 'github', host: 'github.com', login: 'work', source: 'oauth', isDefault: false },
    { id: 'a1', provider: 'ado', host: 'dev.azure.com', login: 'a@contoso.test', source: 'azure-cli', isDefault: true },
];

describe('ProjectAccountRows', () => {
    beforeEach(() => { mocks.request.mockReset(); mocks.baseUrls.length = 0; });

    it('shows a picker per host on the owning server and saves a project binding', async () => {
        mocks.request.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
            if (!options?.method) return { accounts, rules: [], bindings: [], githubSignIn: true };
            return { accounts, rules: [], bindings: [{ scope: 'project', key: 'p1', host: 'github.com', login: 'work' }], githubSignIn: true };
        });
        await act(async () => { render(<ProjectAccountRows projectId="p1" baseUrl="https://remote.test" />); });
        expect(mocks.baseUrls).toContain('https://remote.test');
        const select = screen.getByTestId('project-settings-account-select-github.com') as HTMLSelectElement;
        expect(select.value).toBe('');
        expect(select.options[0].text).toBe('Automatic (me)');
        expect(screen.getByTestId('project-settings-account-dev.azure.com')).toBeDefined();
        await act(async () => { fireEvent.change(select, { target: { value: 'work' } }); });
        expect(mocks.request).toHaveBeenCalledWith('/accounts/bindings', { method: 'PUT', body: { scope: 'project', key: 'p1', host: 'github.com', login: 'work' } });
        expect(select.value).toBe('work');
    });

    it('says where to add accounts when the server has none', async () => {
        mocks.request.mockResolvedValue({ accounts: [], rules: [], bindings: [], githubSignIn: false });
        await act(async () => { render(<ProjectAccountRows projectId="p1" />); });
        expect(screen.getByTestId('project-settings-accounts-empty').textContent).toContain('Settings, Providers');
    });
});
