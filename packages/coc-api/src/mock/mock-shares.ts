/**
 * Mock artifact shares: accounts connect as soon as their sign-in is asked for
 * again, and links lead nowhere. Error codes follow the real server
 * (`coc-native/rust/server/src/services/share_service.rs`).
 */
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ShareAudience, ShareSchema, StorageAccountSchema, StorageSignInSchema, StorageSignInState,
    type Share, type ShareService, type StorageAccount, type StorageSignIn,
} from '../gen/coc/v1/share_pb';

const ONEDRIVE = { id: 'onedrive', name: 'OneDrive' };
const SIGN_IN_MS = 15 * 60_000;

/** One personal and one work account; each sign-in connects the next one. */
const PEOPLE = [
    { id: 'personal', login: 'pat@outlook.example', displayName: 'Pat Home', audiences: [ShareAudience.ANYONE] },
    { id: 'work', login: 'pat@contoso.example', displayName: 'Pat Work', audiences: [ShareAudience.ORGANIZATION, ShareAudience.ANYONE] },
];

export function createMockShareService(): ServiceImpl<typeof ShareService> {
    const accounts = new Map<string, StorageAccount>();
    const signIns = new Map<string, StorageSignIn>();
    const shares = new Map<string, Share>();
    let made = 0;

    const known = <T>(map: Map<string, T>, id: string, what: string): T => {
        const found = map.get(id);
        if (!found) {throw new ConnectError(what, Code.NotFound);}
        return found;
    };

    return {
        listStorageAccounts: () => ({ accounts: [...accounts.values()], providers: [ONEDRIVE] }),
        createStorageSignIn: req => {
            if (req.providerId !== ONEDRIVE.id) {throw new ConnectError('Unknown storage provider', Code.InvalidArgument);}
            const signIn = create(StorageSignInSchema, {
                id: `sign-in-${++made}`, providerId: req.providerId, state: StorageSignInState.WAITING,
                userCode: 'MOCK-CODE', verificationUri: 'https://example.com/device', expiresAt: BigInt(Date.now() + SIGN_IN_MS),
            });
            signIns.set(signIn.id, signIn);
            return { signIn };
        },
        getStorageSignIn: req => {
            const signIn = known(signIns, req.id, 'Unknown sign-in');
            if (signIn.state !== StorageSignInState.WAITING) {return { signIn };}
            const person = PEOPLE.find(p => !accounts.has(p.id)) ?? PEOPLE[0];
            const account = create(StorageAccountSchema, { providerId: signIn.providerId, ...person });
            accounts.set(account.id, account);
            const done = create(StorageSignInSchema, { id: signIn.id, providerId: signIn.providerId, state: StorageSignInState.DONE, account });
            signIns.set(done.id, done);
            return { signIn: done };
        },
        answerStorageSignIn: req => {
            known(signIns, req.id, 'Unknown sign-in');
            throw new ConnectError("This sign-in doesn't wait for a code. Start again.", Code.FailedPrecondition);
        },
        deleteStorageSignIn: req => {
            known(signIns, req.id, 'Unknown sign-in');
            signIns.delete(req.id);
            return {};
        },
        deleteStorageAccount: req => {
            known(accounts, req.id, 'Unknown account');
            if ([...shares.values()].some(share => share.accountId === req.id)) {
                throw new ConnectError('Artifacts are shared with this account. Stop sharing them first.', Code.FailedPrecondition);
            }
            accounts.delete(req.id);
            return {};
        },
        listShares: req => ({ shares: [...shares.values()].filter(share => !req.documentId || share.documentId === req.documentId) }),
        createShare: req => {
            if (!req.documentId) {throw new ConnectError('document_id is required', Code.InvalidArgument);}
            const account = accounts.get(req.accountId);
            if (!account) {throw new ConnectError("The storage account isn't connected. Connect it again.", Code.FailedPrecondition);}
            const audience = req.audience || account.audiences[0];
            if (!account.audiences.includes(audience)) {
                throw new ConnectError("This account can't share with the people you chose", Code.InvalidArgument);
            }
            if (shares.has(req.documentId)) {throw new ConnectError('This artifact is already shared', Code.AlreadyExists);}
            const share = create(ShareSchema, {
                documentId: req.documentId, accountId: account.id, audience, url: `https://example.com/s/${++made}`,
            });
            shares.set(share.documentId, share);
            return { share };
        },
        updateShare: req => ({ share: known(shares, req.documentId, "This artifact isn't shared") }),
        deleteShare: req => {
            known(shares, req.documentId, "This artifact isn't shared");
            shares.delete(req.documentId);
            return {};
        },
    };
}
