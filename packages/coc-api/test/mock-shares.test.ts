import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { ShareAudience, ShareService, StorageSignInState } from '../src';
import { createMockShareService } from '../src/mock/mock-shares';

describe('the mock ShareService', () => {
    it('connects an account, shares an artifact and stops sharing it', async () => {
        const client = createClient(ShareService, createRouterTransport(router => {
            router.service(ShareService, createMockShareService());
        }));
        await expect(client.createStorageSignIn({})).rejects.toMatchObject({ code: Code.InvalidArgument });
        const [{ id: providerId }] = (await client.listStorageAccounts({})).providers;
        const { signIn } = await client.createStorageSignIn({ providerId });
        expect(signIn).toMatchObject({ state: StorageSignInState.WAITING, userCode: 'MOCK-CODE' });
        await expect(client.answerStorageSignIn({ id: signIn!.id, code: 'x' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        const done = (await client.getStorageSignIn({ id: signIn!.id })).signIn!;
        expect(done.state).toBe(StorageSignInState.DONE);
        const accountId = done.account!.id;
        expect((await client.listStorageAccounts({})).accounts.map(a => a.id)).toEqual([accountId]);

        const asked = { documentId: 'doc', accountId };
        await expect(client.createShare({ ...asked, accountId: 'none' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(client.createShare({ ...asked, audience: ShareAudience.ORGANIZATION })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect((await client.createShare(asked)).share!.audience).toBe(ShareAudience.ANYONE);
        await expect(client.createShare(asked)).rejects.toMatchObject({ code: Code.AlreadyExists });
        expect((await client.listShares({ documentId: 'other' })).shares).toEqual([]);
        expect((await client.updateShare({ documentId: 'doc' })).share!.url).not.toBe('');
        await expect(client.deleteStorageAccount({ id: accountId })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await client.deleteShare({ documentId: 'doc' });
        await expect(client.deleteShare({ documentId: 'doc' })).rejects.toMatchObject({ code: Code.NotFound });
        await client.deleteStorageAccount({ id: accountId });
        expect((await client.listStorageAccounts({})).accounts).toEqual([]);
    });
});
