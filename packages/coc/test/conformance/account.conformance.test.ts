/**
 * SettingService account checks and ExtensionService MCP sign-in checks that
 * change nothing on the host: adding a GitHub token or signing in needs
 * GitHub, so the happy paths stay in test/server/accounts/rpc-accounts.test.ts
 * and test/server/mcp-oauth/rpc-mcp-auth.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { ExtensionService, McpAuthStatus, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode } from './helpers';

describe.each(conformanceTargets())('Accounts and MCP sign-ins ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    it('lists no accounts on a fresh data directory', async () => {
        const answer = await t.client(SettingService).listAccounts({});
        if (t.isolated) {expect(answer.accounts).toEqual([]);}
        else {expect(Array.isArray(answer.accounts)).toBe(true);}
    });

    it('validates account writes before touching anything', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.createAccount({}), Code.InvalidArgument);
        await expectCode(settings.createAccount({ source: { case: 'githubToken', value: { token: ' ', host: '' } } }), Code.InvalidArgument);
        await expectCode(settings.createAccount({ source: { case: 'azureCli', value: { upn: '', tenant: '' } } }), Code.InvalidArgument);
        await expectCode(settings.updateAccount({}), Code.InvalidArgument);
        await expectCode(settings.updateAccount({ account: { id: 'github:github.com:nobody-here', isDefault: false }, updateMask: { paths: ['is_default'] } }), Code.InvalidArgument);
        await expectCode(settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'accounts.rules': fromJson(ValueSchema, 'nope') } }), Code.InvalidArgument);
        await expectCode(settings.updateSettings({ scope: { kind: SettingScopeKind.WORKSPACE }, values: { 'accounts.bindings.github.com': fromJson(ValueSchema, 'me') } }), Code.InvalidArgument);
    });

    it('answers not_found for unknown accounts and sign-ins', async () => {
        const settings = t.client(SettingService);
        await expectCode(settings.deleteAccount({ id: 'github:github.com:nobody-here' }), Code.NotFound);
        await expectCode(settings.updateAccount({ account: { id: 'github:github.com:nobody-here', isDefault: true }, updateMask: { paths: ['is_default'] } }), Code.NotFound);
        await expectCode(settings.getAccountSignIn({ id: 'sign-in-unknown' }), Code.NotFound);
        await expectCode(settings.deleteAccountSignIn({ id: 'sign-in-unknown' }), Code.NotFound);
    });

    // Only coc-server has these; the refusal of a Node server without it is in mcp-oauth-feature-gate-startup.test.ts.
    it.skipIf(factory.name === 'node server')('lists MCP sign-ins and refuses bad ones', async () => {
        const ext = t.client(ExtensionService);
        const { requests } = await ext.listMcpAuthRequests({ status: McpAuthStatus.PENDING });
        if (t.isolated) {expect(requests).toEqual([]);}
        await expectCode(ext.createMcpAuthRequest({}), Code.InvalidArgument);
        await expectCode(ext.getMcpAuthRequest({ id: 'mcp-auth-unknown' }), Code.NotFound);
        await expectCode(ext.deleteMcpAuthRequest({ id: 'mcp-auth-unknown' }), Code.NotFound);
        await expectCode(ext.updateMcpAuthRequest({ id: 'mcp-auth-unknown', status: McpAuthStatus.COMPLETED }), Code.NotFound);
    });
});
