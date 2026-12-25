import { afterAll, beforeAll, describe, expect } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { ExtensionService, LanguageServerRejectionSchema } from '@plusplusoneplusplus/coc-api';
import { itUnlessGap } from './helpers';
import { conformanceTargets, type ConformanceTarget } from './targets';

describe.each(conformanceTargets())('ExtensionService language servers ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const onServer = itUnlessGap(factory, 'extensions');
    const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('expected a failure'); }, (err: unknown) => ConnectError.from(err));

    onServer('reads a repo with no stored config as missing, with presets', async () => {
        const { languageServers } = await t.client(ExtensionService).getLanguageServers({ repoId: 'conformance-lsp-missing' });
        expect(languageServers!.status).toBe('missing');
        expect(languageServers!.definitions).toEqual([]);
        expect(languageServers!.effective.length).toBeGreaterThan(0);
    });

    onServer('stores a definition, then refuses an invalid one with the stored config', async () => {
        const client = t.client(ExtensionService);
        const repoId = 'conformance-lsp-write';
        const definition = { id: 'fixture', displayName: 'Fixture', languageIds: ['fixture'], filePatterns: ['**/*.fixture'], command: 'node', args: ['--stdio'], rootMarkers: [] };
        const saved = await client.updateLanguageServers({ repoId, languageServers: { definitions: [definition] } });
        expect(saved.languageServers!.definitions.map(d => d.id)).toEqual(['fixture']);
        const err = await failure(client.updateLanguageServers({ repoId, languageServers: { definitions: [{ id: 'broken' }] } }));
        expect(err.code).toBe(Code.InvalidArgument);
        const [rejection] = err.findDetails(LanguageServerRejectionSchema);
        expect(rejection.errors.length).toBeGreaterThan(0);
        expect(rejection.definitions.map(d => d.id)).toEqual(['fixture']);
    });

    onServer('refuses to install a server it cannot install', async () => {
        const err = await failure(t.client(ExtensionService).installLanguageServer({ repoId: 'conformance-lsp-missing', definitionId: 'no-such-server' }));
        expect(err.code).toBe(Code.InvalidArgument);
    });
});
