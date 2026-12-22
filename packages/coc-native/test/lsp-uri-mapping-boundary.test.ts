/**
 * N-API boundary tests for language-server URI mapping.
 *
 * `rust/core/tests/lsp_uri_mapping.rs` pins both flavours of the Rust core
 * against the TypeScript it replaced. This replays this host's flavour of the
 * same golden through the wrapper (JSON text both ways, `undefined` for
 * absent results), and `isInsideRoot`'s explicit flavour for the other one.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    browserDocumentUri,
    collectUris,
    externalResourceUri,
    isInsideRoot,
    parseBrowserDocumentUri,
    parseExternalResourceUri,
    resolveWorkspaceDocument,
    textDocumentUri,
    toBrowserUri,
    toServerUri,
    translateUrisToBrowser,
    translateUrisToServer,
} from '../src/language-server-uris';

type Row = Record<string, any>;
const golden = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/lsp_uri_mapping/golden.json'), 'utf8'),
) as Record<'posix' | 'win32', Record<string, Row[]>>;
const host = golden[process.platform === 'win32' ? 'win32' : 'posix'];

describe('language-server URI mapping through the wrapper', () => {
    it('builds and parses browser and external URIs', () => {
        for (const row of host.browserDocumentUri) {
            expect(browserDocumentUri(row.workspaceId, row.relativePath)).toBe(row.out);
        }
        for (const row of host.parseBrowserDocumentUri) {
            expect(parseBrowserDocumentUri(row.uri) ?? null).toEqual(row.out);
        }
        for (const row of host.externalResourceUri) {
            expect(externalResourceUri(row.resourceId, row.displayName)).toBe(row.out);
        }
        for (const row of host.parseExternalResourceUri) {
            expect(parseExternalResourceUri(row.uri) ?? null).toEqual(row.out);
        }
        expect(parseBrowserDocumentUri('file:///x')).toBeUndefined();
    });

    it('resolves workspace documents and maps URIs both ways', () => {
        for (const row of host.resolveWorkspaceDocument) {
            expect(resolveWorkspaceDocument(row.root, row.relativePath)).toEqual(row.out);
        }
        for (const row of host.isInsideRoot) {
            expect(isInsideRoot(row.root, row.candidate)).toBe(row.out);
        }
        for (const row of host.toServerUri) {
            expect(toServerUri(row.uri, row.workspaceId, row.root)).toEqual(row.out);
        }
        for (const row of host.toBrowserUri) {
            expect(toBrowserUri(row.uri, row.workspaceId, row.root)).toBe(row.out);
        }
    });

    it('answers isInsideRoot with an explicit flavour on any host', () => {
        for (const [flavour, windows] of [['posix', false], ['win32', true]] as const) {
            for (const row of golden[flavour].isInsideRoot) {
                expect(isInsideRoot(row.root, row.candidate, { windows })).toBe(row.out);
            }
        }
    });

    it('collects and translates payload URIs without touching the input', () => {
        for (const row of host.collectUris) {
            expect(collectUris(row.value)).toEqual(row.out);
        }
        for (const row of host.translateToServer) {
            const before = JSON.stringify(row.value);
            expect(translateUrisToServer(row.value, row.workspaceId, row.root)).toEqual(row.out);
            expect(JSON.stringify(row.value)).toBe(before);
        }
        for (const row of host.translateToBrowser) {
            const external = row.external ? new Map(Object.entries(row.external as Record<string, string>)) : undefined;
            expect(translateUrisToBrowser(row.value, row.workspaceId, row.root, external)).toEqual(row.out.value);
        }
        expect(collectUris(undefined)).toEqual([]);
        expect(translateUrisToServer(undefined, 'ws1', '/ws')).toEqual({ ok: true, value: undefined });
        expect(translateUrisToBrowser(undefined, 'ws1', '/ws')).toBeUndefined();
    });

    it('reads textDocument.uri only when it is a string', () => {
        expect(textDocumentUri({ textDocument: { uri: 'file:///a' } })).toBe('file:///a');
        expect(textDocumentUri({ textDocument: { uri: 1 } })).toBeUndefined();
        expect(textDocumentUri({ textDocument: null })).toBeUndefined();
        expect(textDocumentUri(null)).toBeUndefined();
        expect(textDocumentUri('x')).toBeUndefined();
    });
});
