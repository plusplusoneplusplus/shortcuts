import { describe, expect, it } from 'vitest';
import { listAzureCliAccounts, parseAzAccountList, parseAzDeviceCodeMessage } from '../../src/accounts';

const list = [
    { id: 'sub-1', tenantId: 'T1', name: 'Dev', isDefault: false, user: { name: 'alice@contoso.test', type: 'user' } },
    { id: 'sub-2', tenantId: 'T1', name: 'Prod', isDefault: true, user: { name: 'Alice@contoso.test', type: 'user' } },
    { id: 'T2', tenantId: 'T2', name: 'N/A(tenant level account)', isDefault: false, user: { name: 'bob@fabrikam.test', type: 'user' } },
    { id: 'sub-3', tenantId: 'T1', name: 'SP', isDefault: false, user: { name: 'app-id', type: 'servicePrincipal' } },
];

describe('Azure CLI accounts', () => {
    it('keeps one entry per user + tenant, preferring the active subscription, and skips service principals', () => {
        expect(parseAzAccountList(JSON.stringify(list))).toEqual([
            { upn: 'Alice@contoso.test', tenant: 'T1', subscription: 'sub-2', label: 'Prod', isActive: true },
            { upn: 'bob@fabrikam.test', tenant: 'T2', subscription: 'T2', label: 'N/A(tenant level account)', isActive: false },
        ]);
    });

    it('tolerates bad output', () => {
        expect(parseAzAccountList('not json')).toEqual([]);
        expect(parseAzAccountList('{}')).toEqual([]);
    });

    it('runs az account list --all', async () => {
        const calls: string[][] = [];
        await listAzureCliAccounts(async args => { calls.push(args); return '[]'; });
        expect(calls).toEqual([['account', 'list', '--all', '--output', 'json']]);
    });

    it('reads the device code from az login output', () => {
        expect(parseAzDeviceCodeMessage('WARNING: To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD12345 to authenticate.'))
            .toEqual({ verificationUri: 'https://microsoft.com/devicelogin', userCode: 'ABCD12345' });
        expect(parseAzDeviceCodeMessage('nothing here')).toBeNull();
    });
});
