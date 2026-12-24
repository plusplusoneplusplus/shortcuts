/**
 * Mock artifact shares: accounts connect as soon as their sign-in is asked for
 * again, a bucket takes any key, and links lead nowhere. Error codes follow the real server
 * (`coc-native/rust/server/src/services/share_service.rs`).
 */
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    ShareAudience, ShareSchema, StorageAccountSchema, StorageLinks, StorageSignInSchema, StorageSignInState,
    type Share, type ShareService, type StorageAccount, type StorageSignIn,
} from '../gen/coc/v1/share_pb';

const ONEDRIVE = { id: 'onedrive', name: 'OneDrive' };
const S3 = {
    id: 's3', name: 'Amazon S3',
    fields: [
        { id: 'bucket', name: 'Bucket' }, { id: 'region', name: 'Region' }, { id: 'accessKeyId', name: 'Access key ID' },
        { id: 'secretAccessKey', name: 'Secret access key', isSecret: true },
        { id: 'address', name: 'Endpoint, if not the usual one', isOptional: true },
        { id: 'publicAddress', name: 'Public address, if files open at another one', isOptional: true },
    ],
};
const LINK_MS = 7 * 24 * 60 * 60_000;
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

    const linkOf = (account: StorageAccount) => ({
        url: `https://example.com/s/${++made}`,
        expiresAt: account.links === StorageLinks.EXPIRING ? BigInt(Date.now() + LINK_MS) : 0n,
    });

    return {
        listStorageAccounts: () => ({ accounts: [...accounts.values()], providers: [ONEDRIVE, S3] }),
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
            const account = create(StorageAccountSchema, { providerId: signIn.providerId, links: StorageLinks.PERMANENT, ...person });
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
        createStorageAccount: req => {
            if (req.providerId !== S3.id) {throw new ConnectError('Unknown storage provider', Code.InvalidArgument);}
            const missing = S3.fields.find(field => !field.isOptional && !req.fields[field.id]?.trim());
            if (missing) {throw new ConnectError(`${missing.name} is missing`, Code.InvalidArgument);}
            if (!req.links) {throw new ConnectError('links is required', Code.InvalidArgument);}
            const { bucket } = req.fields;
            const account = create(StorageAccountSchema, {
                id: `s3.${bucket}`, providerId: S3.id, login: bucket, audiences: [ShareAudience.ANYONE], links: req.links,
            });
            accounts.set(account.id, account);
            return { account };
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
                documentId: req.documentId, accountId: account.id, audience, ...linkOf(account),
            });
            shares.set(share.documentId, share);
            return { share };
        },
        updateShare: req => ({ share: known(shares, req.documentId, "This artifact isn't shared") }),
        renewShare: req => {
            const share = known(shares, req.documentId, "This artifact isn't shared");
            const account = known(accounts, share.accountId, 'Unknown account');
            if (account.links !== StorageLinks.EXPIRING) {
                throw new ConnectError("This link doesn't end, so it needs no new one", Code.FailedPrecondition);
            }
            const renewed = create(ShareSchema, { ...share, ...linkOf(account) });
            shares.set(renewed.documentId, renewed);
            return { share: renewed };
        },
        deleteShare: req => {
            known(shares, req.documentId, "This artifact isn't shared");
            shares.delete(req.documentId);
            return {};
        },
    };
}
