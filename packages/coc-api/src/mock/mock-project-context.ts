import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    CheckoutState, ContextItemSchema, ContextKind, RemoteEntrySchema,
    type ContextItem, type Project, type ProjectService, type RemoteEntry,
} from '../gen/coc/v1/project_pb';

type ContextMethods = Pick<ServiceImpl<typeof ProjectService>,
    'listContextItems' | 'createContextItems' | 'updateContextItem' | 'deleteContextItem' | 'listRemoteRepos'>;

/** Context items per project id: the project's repos as checkouts, plus one ADO repo not cloned yet on proj-coc. */
export function defaultMockContext(projects: readonly Project[]): Record<string, ContextItem[]> {
    const out: Record<string, ContextItem[]> = {};
    for (const p of projects) {
        out[p.id] = p.repos.map(r => {
            const github = r.remoteUrl.startsWith('https://github.com/');
            return create(ContextItemSchema, {
                id: r.id, kind: !r.remoteUrl ? ContextKind.FOLDER : github ? ContextKind.GITHUB : ContextKind.GIT,
                name: github ? r.remoteUrl.slice('https://github.com/'.length) : r.name,
                url: r.remoteUrl, webUrl: github ? r.remoteUrl : '', workspaceId: r.id, rootPath: r.rootPath,
                checkout: CheckoutState.OWN, machine: r.remoteUrl ? '' : 'This computer', missing: r.missing,
            });
        });
    }
    out['proj-coc']?.push(create(ContextItemSchema, {
        id: 'repo:dev.azure.com/example/platform/infra', kind: ContextKind.ADO, name: 'example/platform/infra',
        url: 'https://dev.azure.com/example/platform/_git/infra', webUrl: 'https://dev.azure.com/example/platform/_git/infra',
        branch: 'release', readOnly: true, note: 'Deploy scripts', checkout: CheckoutState.NONE,
    }));
    out['proj-coc']?.find(i => i.id === 'repo-shortcuts')?.pinnedFiles.push('AGENTS.md');
    return out;
}

const GITHUB_REPOS = ['example/shortcuts', 'example/coc-ios', 'example/website', 'example/infra-tools'];
const ADO_REPOS: Record<string, Record<string, string[]>> = { example: { platform: ['infra', 'pipelines'], mobile: ['app'] } };

function keyOf(url: string): { key: string; kind: ContextKind; name: string; webUrl: string } {
    const u = url.trim();
    if (/^https?:\/\/[^/]*@/.test(u) || /:\/\/[^/@]*:[^/@]*@/.test(u)) {
        throw new ConnectError('Remove the user name and password from the URL: CoC signs in with your connected account', Code.InvalidArgument);
    }
    const gh = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
    if (gh) {return { key: `github.com/${gh[1]}/${gh[2]}`.toLowerCase(), kind: ContextKind.GITHUB, name: `${gh[1]}/${gh[2]}`, webUrl: `https://github.com/${gh[1]}/${gh[2]}` };}
    const ado = /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+?)\/?$/.exec(u);
    if (ado) {return { key: `dev.azure.com/${ado[1]}/${ado[2]}/${ado[3]}`.toLowerCase(), kind: ContextKind.ADO, name: `${ado[1]}/${ado[2]}/${ado[3]}`, webUrl: u };}
    const git = /^(?:https:\/\/|git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(u);
    if (git) {return { key: `${git[1]}/${git[2]}`.toLowerCase(), kind: ContextKind.GIT, name: git[2], webUrl: '' };}
    throw new ConnectError(`"${u}" is not a repo URL`, Code.InvalidArgument);
}

/**
 * Mock context RPCs. Clones finish at once, except URLs containing "broken",
 * which fail. ListRemoteRepos with login "signed-out" answers
 * FAILED_PRECONDITION, so clients can show the sign-in state.
 */
/** Clone an item with no checkout: a URL with "broken" in it fails. */
function cloneItem(item: ContextItem): void {
    if (item.checkout !== CheckoutState.NONE && item.checkout !== CheckoutState.FAILED) {return;}
    if (item.url.includes('broken')) {
        item.checkout = CheckoutState.FAILED;
        item.checkoutError = 'git clone failed: repository not found';
    } else {
        item.checkout = CheckoutState.MANAGED;
        item.checkoutError = '';
        item.rootPath = `/mock/.coc/clones/${keyOf(item.url).key}`;
    }
}

export function createMockProjectContext(context: Record<string, ContextItem[]>, project: (id: string) => Project): ContextMethods {
    const itemsOf = (projectId: string) => {
        project(projectId);
        return (context[projectId] ??= []);
    };
    const out = (projectId: string) => ({ items: itemsOf(projectId).map(i => clone(ContextItemSchema, i)) });
    const find = (projectId: string, itemId: string) => {
        const item = itemsOf(projectId).find(i => i.id === itemId);
        if (!item) {throw new ConnectError(`context item ${itemId} not found`, Code.NotFound);}
        return item;
    };
    const filter = (names: string[], query: string) => names.filter(n => n.toLowerCase().includes(query.toLowerCase()));
    const repoEntry = (kind: ContextKind, name: string, url: string): RemoteEntry =>
        create(RemoteEntrySchema, { kind, name, url, webUrl: url, defaultBranch: 'main', private: name.includes('infra') });

    return {
        listContextItems: (req) => out(req.projectId),
        createContextItems: (req) => {
            const items = itemsOf(req.projectId);
            if (req.repos.length === 0 || req.repos.length > 50) {throw new ConnectError('repos must hold 1 to 50 repos', Code.InvalidArgument);}
            const have = new Set(items.filter(i => i.url).map(i => keyOf(i.url).key));
            const added = req.repos.map(r => ({ r, parsed: keyOf(r.url) }));
            for (const { r, parsed } of added) {
                if (have.has(parsed.key)) {continue;}
                have.add(parsed.key);
                items.push(create(ContextItemSchema, {
                    id: `repo:${parsed.key}`, kind: parsed.kind, name: parsed.name, url: r.url.trim(), webUrl: parsed.webUrl,
                    branch: r.branch, readOnly: r.readOnly, note: r.note, checkout: CheckoutState.NONE,
                }));
            }
            return out(req.projectId);
        },
        updateContextItem: (req) => {
            const paths = req.updateMask?.paths ?? [];
            if (!req.item) {throw new ConnectError('item is required', Code.InvalidArgument);}
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !['branch', 'read_only', 'note', 'pinned_files', 'checkout'].includes(p));
            if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const item = find(req.projectId, req.item.id);
            if (paths.includes('checkout')) {
                if (paths.length > 1) {throw new ConnectError('checkout is updated on its own', Code.InvalidArgument);}
                if (req.item.checkout !== CheckoutState.CLONING) {throw new ConnectError('checkout can only be set to CHECKOUT_STATE_CLONING', Code.InvalidArgument);}
                cloneItem(item);
                return out(req.projectId);
            }
            if (paths.includes('branch')) {
                if (req.item.branch && item.kind === ContextKind.FOLDER) {throw new ConnectError('A folder has no branch to choose', Code.InvalidArgument);}
                item.branch = req.item.branch.trim();
            }
            if (paths.includes('read_only')) {item.readOnly = req.item.readOnly;}
            if (paths.includes('note')) {item.note = req.item.note.trim();}
            if (paths.includes('pinned_files')) {
                const pins = [...new Set(req.item.pinnedFiles.map(p => p.trim().replace(/\\/g, '/').replace(/^\/+/, '')))];
                if (pins.some(p => !p || p.split('/').includes('..'))) {throw new ConnectError('Give a file path inside the repo, like docs/plan.md', Code.InvalidArgument);}
                item.pinnedFiles = pins;
            }
            return out(req.projectId);
        },
        deleteContextItem: (req) => {
            const item = find(req.projectId, req.itemId);
            context[req.projectId] = itemsOf(req.projectId).filter(i => i !== item);
            return out(req.projectId);
        },
        listRemoteRepos: (req) => {
            if (req.login === 'signed-out') {throw new ConnectError('Sign in to an account for this host in Settings > Accounts', Code.FailedPrecondition);}
            switch (req.source.case) {
                case 'github':
                    return { entries: filter(GITHUB_REPOS, req.source.value.query).map(n => repoEntry(ContextKind.GITHUB, n, `https://github.com/${n}.git`)) };
                case 'adoOrgs':
                    return { entries: Object.keys(ADO_REPOS).map(name => create(RemoteEntrySchema, { kind: ContextKind.ADO, name })) };
                case 'adoProjects':
                    return { entries: Object.keys(ADO_REPOS[req.source.value.org] ?? {}).sort().map(name => create(RemoteEntrySchema, { kind: ContextKind.ADO, name })) };
                case 'ado': {
                    const { org, project: proj, query } = req.source.value;
                    return { entries: filter(ADO_REPOS[org]?.[proj] ?? [], query).map(n => repoEntry(ContextKind.ADO, n, `https://dev.azure.com/${org}/${proj}/_git/${n}`)) };
                }
                default:
                    throw new ConnectError('source is required', Code.InvalidArgument);
            }
        },
    };
}
