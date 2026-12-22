/**
 * ExtensionService language-server RPCs over language-servers/config-ops.ts:
 * a repo's config with presets layered in, its live sessions, one-click
 * installs and session retries. Definitions travel as JSON objects
 * (google.protobuf.Struct) in the language-servers.json shape.
 */

import type { LanguageServerDefinition } from '@plusplusoneplusplus/coc-native';
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    LanguageServerRejectionSchema, LanguageServersSchema, type ExtensionService, type LanguageServers,
} from '@plusplusoneplusplus/coc-api';
import {
    LanguageServerOpError, type LanguageServerConfigPatch, type LanguageServerConfigResponse, type LanguageServerOps,
} from '../language-servers';

type LanguageServerRpcs = Pick<ServiceImpl<typeof ExtensionService>,
    'getLanguageServers' | 'updateLanguageServers' | 'installLanguageServer' | 'retryLanguageServer'>;

const MASK_FIELDS = ['definitions', 'search_paths', 'disabled'];

const asJson = (d: LanguageServerDefinition) => JSON.parse(JSON.stringify(d)) as JsonObject;

export function toLanguageServers(r: LanguageServerConfigResponse): LanguageServers {
    return create(LanguageServersSchema, {
        definitions: r.definitions.map(asJson),
        effective: r.effective.map(asJson),
        startable: r.startable.map(asJson),
        searchPaths: r.searchPaths,
        disabled: r.disabled,
        installable: r.installable,
        status: r.status,
        warnings: r.warnings,
        sessions: r.runtimes.map(s => {
            const at = s.lastAttemptAt ? new Date(s.lastAttemptAt) : undefined;
            return {
                id: s.sessionId,
                definitionId: s.definitionId,
                displayName: s.displayName,
                projectRoot: s.projectRoot,
                status: s.status,
                detail: s.detail ?? '',
                runtime: s.runtime ?? '',
                recoveryCommand: s.recoveryCommand ?? '',
                lastAttemptAt: at && !Number.isNaN(at.getTime()) ? timestampFromDate(at) : undefined,
            };
        }),
    });
}

const CODES: Record<LanguageServerOpError['kind'], Code> = {
    'invalid': Code.InvalidArgument,
    'not-found': Code.NotFound,
    'unavailable': Code.Unavailable,
    'failed': Code.Internal,
};

function toConnectError(error: unknown): unknown {
    if (!(error instanceof LanguageServerOpError)) return error;
    const details = error.rejection ? [{
        desc: LanguageServerRejectionSchema,
        value: {
            errors: error.rejection.errors,
            definitions: error.rejection.config.definitions.map(asJson),
            searchPaths: error.rejection.config.searchPaths,
            disabled: error.rejection.config.disabled,
        },
    }] : [];
    return new ConnectError(error.message, CODES[error.kind], undefined, details);
}

async function call(work: () => Promise<LanguageServerConfigResponse>): Promise<{ languageServers: LanguageServers }> {
    try {
        return { languageServers: toLanguageServers(await work()) };
    } catch (error) {
        throw toConnectError(error);
    }
}

export function createLanguageServerRpcs(ops: LanguageServerOps | undefined): LanguageServerRpcs {
    const languageServers = (repoId: string): LanguageServerOps => {
        if (!ops) throw new ConnectError('language servers are not served here', Code.Unimplemented);
        if (!repoId) throw new ConnectError('repo_id is required', Code.InvalidArgument);
        return ops;
    };
    return {
        getLanguageServers: (req) => call(() => languageServers(req.repoId).get(req.repoId)),
        updateLanguageServers(req) {
            const paths = req.updateMask?.paths ?? [];
            const unknown = paths.filter(p => !MASK_FIELDS.includes(p));
            if (unknown.length) throw new ConnectError(`cannot update ${unknown.join(', ')}`, Code.InvalidArgument);
            const ls = req.languageServers;
            const all = paths.length === 0;
            const patch: LanguageServerConfigPatch = {};
            if (all || paths.includes('definitions')) patch.definitions = (ls?.definitions ?? []) as unknown as LanguageServerDefinition[];
            if (all || paths.includes('search_paths')) patch.searchPaths = ls?.searchPaths ?? [];
            if (all || paths.includes('disabled')) patch.disabled = ls?.disabled ?? [];
            return call(() => languageServers(req.repoId).save(req.repoId, patch, all ? 'replace' : 'patch'));
        },
        installLanguageServer: (req) => call(() => languageServers(req.repoId).install(req.repoId, req.definitionId)),
        retryLanguageServer: (req) => call(() => languageServers(req.repoId).retry(req.repoId, req.sessionId)),
    };
}
