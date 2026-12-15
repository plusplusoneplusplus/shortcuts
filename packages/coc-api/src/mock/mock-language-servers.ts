/**
 * Mock language servers: one TypeScript preset, per-repo stored config, no
 * live sessions and nothing installable. A definition without an id or a
 * command is refused like the real server does, with a rejection detail.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    LanguageServerRejectionSchema, LanguageServersSchema, type ExtensionService, type LanguageServers,
} from '../gen/coc/v1/extension_pb';

type LanguageServerRpcs = Pick<ServiceImpl<typeof ExtensionService>,
    'getLanguageServers' | 'updateLanguageServers' | 'installLanguageServer' | 'retryLanguageServer'>;

interface Stored { definitions: JsonObject[]; searchPaths: string[]; disabled: string[] }

const PRESET: JsonObject = {
    id: 'typescript', displayName: 'TypeScript', command: 'typescript-language-server', args: ['--stdio'],
    languages: ['typescript', 'javascript'], fileExtensions: ['.ts', '.tsx', '.js', '.jsx'],
};

export function createMockLanguageServers(): LanguageServerRpcs {
    const repos = new Map<string, Stored>();
    const view = (repoId: string): LanguageServers => {
        const stored = repos.get(repoId);
        const own = stored?.definitions ?? [];
        const effective = [...own, ...(own.some(d => d.id === PRESET.id) ? [] : [PRESET])];
        const disabled = stored?.disabled ?? [];
        return create(LanguageServersSchema, {
            definitions: own, effective, startable: effective.filter(d => !disabled.includes(String(d.id))),
            searchPaths: stored?.searchPaths ?? [], disabled, installable: [],
            status: stored ? 'ok' : 'missing', warnings: [], sessions: [],
        });
    };
    const repo = (repoId: string) => {
        if (!repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        return repoId;
    };
    return {
        getLanguageServers: (req) => ({ languageServers: view(repo(req.repoId)) }),
        updateLanguageServers: (req) => {
            const id = repo(req.repoId);
            const paths = req.updateMask?.paths ?? [];
            const all = paths.length === 0;
            const before: Stored = repos.get(id) ?? { definitions: [], searchPaths: [], disabled: [] };
            const base: Stored = all ? { definitions: [], searchPaths: [], disabled: [] } : before;
            const ls = req.languageServers;
            const next: Stored = {
                definitions: all || paths.includes('definitions') ? (ls?.definitions ?? []) : base.definitions,
                searchPaths: all || paths.includes('search_paths') ? (ls?.searchPaths ?? []) : base.searchPaths,
                disabled: all || paths.includes('disabled') ? (ls?.disabled ?? []) : base.disabled,
            };
            const errors = next.definitions.flatMap((d, i) => [
                ...(typeof d.id === 'string' && d.id ? [] : [{ field: `definitions[${i}].id`, message: 'id is required' }]),
                ...(typeof d.command === 'string' && d.command ? [] : [{ field: `definitions[${i}].command`, message: 'command is required' }]),
            ]);
            if (errors.length) {
                throw new ConnectError('Invalid language-server configuration', Code.InvalidArgument, undefined, [{
                    desc: LanguageServerRejectionSchema,
                    value: { errors, definitions: before.definitions, searchPaths: before.searchPaths, disabled: before.disabled },
                }]);
            }
            repos.set(id, next);
            return { languageServers: view(id) };
        },
        installLanguageServer: (req) => {
            repo(req.repoId);
            throw new ConnectError('CoC cannot install this language server on this machine', Code.InvalidArgument);
        },
        retryLanguageServer: (req) => {
            repo(req.repoId);
            throw new ConnectError('Language-server session was not found', Code.NotFound);
        },
    };
}
