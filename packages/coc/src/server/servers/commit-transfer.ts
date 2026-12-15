/**
 * Server-to-server commit transfer behind RemoteServerService.TransferCommits:
 * export commits from a repo on one CoC (this one or a registered remote) with
 * GitService.Diff{format_patch} and apply them on another with GitService.Run{apply_patch}.
 * The browser can't always reach a remote directly (SSH forwards, tunnels), so
 * this server does both calls.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, GitService, type PatchSource, type RunResponse } from '@plusplusoneplusplus/coc-api';
import type { RemoteServerRuntimeService } from './remote-server-runtime-service';

const LOCAL_LABEL = 'Current CoC';
const SHA = /^[a-fA-F0-9]{4,40}$/;

export interface CommitTransferRequest {
    /** Empty = this server. */
    sourceServerId: string;
    sourceRepoId: string;
    /** Oldest first. */
    shas: string[];
    /** Empty = this server. */
    targetServerId: string;
    targetRepoId: string;
    stash: boolean;
}

export interface CommitTransferResult {
    /** The target's apply answer; refusals (dirty, conflicts, repo-mismatch) have success false. */
    result: RunResponse;
    /** What was exported, with the source server filled in. */
    source: PatchSource;
    targetServerLabel: string;
}

export interface CommitTransferDeps {
    runtime: Pick<RemoteServerRuntimeService, 'getServer' | 'healthForServer'>;
    getLocalBaseUrl?: () => string | undefined;
    requestTimeoutMs?: number;
    /** Tests swap in an in-process client. */
    gitClientFor?: (baseUrl: string) => Client<typeof GitService>;
}

interface Endpoint {
    id: string;
    label: string;
    git: Client<typeof GitService>;
}

export type CommitTransfer = (req: CommitTransferRequest) => Promise<CommitTransferResult>;

export function createCommitTransfer(deps: CommitTransferDeps): CommitTransfer {
    const timeoutMs = deps.requestTimeoutMs ?? 30_000;
    const gitClientFor = deps.gitClientFor ?? ((baseUrl: string) => createCocClient(GitService, createCocTransport({ baseUrl })));

    const resolve = async (serverId: string): Promise<Endpoint> => {
        if (!serverId) {
            const local = deps.getLocalBaseUrl?.();
            if (!local) {throw new ConnectError('Current CoC server is not available for a local transfer', Code.Unavailable);}
            return { id: '', label: LOCAL_LABEL, git: gitClientFor(local) };
        }
        const server = deps.runtime.getServer(serverId);
        if (!server) {throw new ConnectError(`Remote server not found: ${serverId}`, Code.NotFound);}
        const health = await deps.runtime.healthForServer(server);
        if (health.status !== 'online' || !health.effectiveUrl) {
            throw new ConnectError(`Remote server "${server.label}" is not online${health.error ? `: ${health.error}` : ''}`, Code.Unavailable);
        }
        return { id: server.id, label: server.label, git: gitClientFor(health.effectiveUrl) };
    };

    /** A remote failure names the server and phase; its Connect code is kept. */
    const onEndpoint = async <T>(endpoint: Endpoint, phase: 'export' | 'apply', call: () => Promise<T>): Promise<T> => {
        try {
            return await call();
        } catch (error) {
            const err = ConnectError.from(error);
            const where = endpoint.id ? `${endpoint.label} (${endpoint.id})` : endpoint.label;
            throw new ConnectError(`Cherry-pick ${phase} failed on ${where}: ${err.rawMessage}`, err.code);
        }
    };

    return async (req) => {
        if (!req.sourceRepoId) {throw new ConnectError('source_repo_id is required', Code.InvalidArgument);}
        if (!req.targetRepoId) {throw new ConnectError('target_repo_id is required', Code.InvalidArgument);}
        const shas = req.shas.map(s => s.trim()).filter(Boolean);
        if (!shas.length) {throw new ConnectError('at least one sha is required', Code.InvalidArgument);}
        if (!shas.every(s => SHA.test(s))) {throw new ConnectError('shas must all be git commit hashes', Code.InvalidArgument);}

        const source = await resolve(req.sourceServerId);
        const target = await resolve(req.targetServerId);
        const exported = await onEndpoint(source, 'export', () =>
            source.git.diff({ repoId: req.sourceRepoId, source: { case: 'formatPatch', value: { shas } } }, { timeoutMs }));
        const patchSource: PatchSource = { ...exported.patchSource!, serverId: source.id, serverLabel: source.label };
        const result = await onEndpoint(target, 'apply', () => target.git.run({
            repoId: req.targetRepoId,
            op: { case: 'applyPatch', value: { patch: exported.diff, stash: req.stash, source: patchSource } },
        }, { timeoutMs }));
        return { result, source: patchSource, targetServerLabel: target.label };
    };
}
