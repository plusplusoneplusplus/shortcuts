import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopilotSDKService } from '../../src/copilot-sdk-service';
import { denyAllPermissions } from '../../src/types';
import { createMockSDKService } from '../../src/testing';
import { responsesFixture, startCopilotFixture } from './fixture-server';

const runtime = vi.hoisted(() => ({ load: vi.fn(() => { throw new Error('SDK must not load'); }), create: vi.fn(() => { throw new Error('Copilot must not spawn'); }) }));
vi.mock('../../src/sdk-esm-loader', () => ({ loadCopilotSdk: runtime.load }));
vi.mock('../../src/sdk-client-factory', () => ({ createSdkClient: runtime.create, getLastCopilotElectronSpawn: vi.fn() }));
const catalog = { data: [{ id: 'gpt-5.4-mini', supported_endpoints: ['/responses'] }] };
const result = { model: 'gpt-5.4-mini-2026-03-17', status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'yes' }] }] };
let service: CopilotSDKService | undefined;
let credentialHome: string;
let fixture: Awaited<ReturnType<typeof startCopilotFixture>>;
beforeEach(async () => {
    credentialHome = await mkdtemp(join(tmpdir(), 'copilot-provider-'));
    vi.stubEnv('COPILOT_HOME', credentialHome);
    fixture = await startCopilotFixture(path => ({ body: path === '/models' ? catalog : result }));
});
afterEach(async () => {
    service?.dispose(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks();
    await fixture.close();
    await rm(credentialHome, { recursive: true, force: true });
});
/** Requests the local Copilot fixture received. */
const requests = () => fixture.calls;
function direct() {
    service = new CopilotSDKService({ transformTransport: 'direct', direct: { credential: { source: 'resolver', resolve: async () => ({ token: 'gho_test', host: 'github.com', login: 'test' }) }, ...fixture.endpoint } });
}
describe('Copilot transform routing', () => {
    it('readiness and transform succeed without SDK import/spawn, preserving a deny callback without invoking it', async () => {
        direct(); const permissions = vi.fn(denyAllPermissions);
        expect(await service!.isTransformAvailable({ model: 'gpt-5.4-mini', loadDefaultMcpConfig: false })).toEqual({ available: true });
        expect(requests()).toHaveLength(0);
        expect(await service!.transform('prompt', { model: 'gpt-5.4-mini', cwd: '/workspace/A', onPermissionRequest: permissions })).toMatchObject({ success: true, text: 'yes', effectiveModel: 'gpt-5.4-mini', providerDiagnostics: { transport: 'direct', reportedModel: 'gpt-5.4-mini-2026-03-17' } });
        expect(permissions).not.toHaveBeenCalled(); expect(runtime.load).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
    });
    it.each([{}, { model: 'gpt-5.4-mini', loadDefaultMcpConfig: true }, { model: 'gpt-5.4-mini', sessionId: 'session' }, { model: 'gpt-5.4-mini', attachments: [] }])('rejects ineligible direct options %# without SDK or HTTP work', async options => {
        direct();
        expect(await service!.transform('prompt', options as any)).toMatchObject({ success: false, errorCode: 'DIRECT_NOT_ELIGIBLE', inferenceDispatched: false });
        expect(requests()).toHaveLength(0); expect(runtime.load).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
    });
    it.each(['COPILOT_OFFLINE', 'COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_API_KEY'])('rejects direct with %s set before external work', async key => {
        direct(); vi.stubEnv(key, 'configured');
        expect(await service!.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ success: false, errorCode: 'DIRECT_CONFIG_INVALID' }); expect(requests()).toHaveLength(0);
    });
    it.each(['', 'auto', 'invalid'])('rejects invalid strategy %s without falling back', async strategy => {
        service = new CopilotSDKService({ transformTransport: strategy as any });
        expect(await service.transform('prompt')).toMatchObject({ success: false, errorCode: 'DIRECT_CONFIG_INVALID' });
        expect(await service.isTransformAvailable()).toMatchObject({ available: false, errorCode: 'DIRECT_CONFIG_INVALID' });
        expect(runtime.load).not.toHaveBeenCalled();
    });
    it.each(['constructor', 'configure'] as const)('reads the active CLI config account by default via %s without spawning', async route => {
        vi.stubEnv('GH_TOKEN', 'gho_ambient');
        const stored = { lastLoggedInUser: { host: 'https://github.com', login: 'active' },
            copilotTokens: { 'https://github.com:active': 'gho_active', 'https://github.com:other': 'gho_other' } };
        await writeFile(join(credentialHome, 'config.json'), JSON.stringify(stored));
        service = new CopilotSDKService(route === 'constructor' ? { transformTransport: 'direct' } : undefined);
        if (route === 'configure') service.configureTransformTransport('direct');
        expect(await service.isTransformAvailable({ model: 'gpt-5.4-mini' })).toEqual({ available: true });
        // The same default credential, sent to the local fixture instead of the public endpoint.
        service.dispose();
        service = new CopilotSDKService({ transformTransport: 'direct', direct: { credential: { source: 'cli-config', account: 'active-cli-account' }, ...fixture.endpoint } });
        expect(await service.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ success: true, text: 'yes' });
        await writeFile(join(credentialHome, 'config.json'), JSON.stringify({ ...stored, lastLoggedInUser: { host: 'https://github.com', login: 'other' } }));
        expect(await service.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ success: true, text: 'yes' });
        expect(requests().map(call => call.authorization)).toEqual(['Bearer gho_active', 'Bearer gho_active', 'Bearer gho_other', 'Bearer gho_other']);
        expect(runtime.load).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
    });
    it.each(['missing-file', 'missing-token'] as const)('reports %s without falling back to CLI or ambient credentials', async scenario => {
        vi.stubEnv('GH_TOKEN', 'gho_ambient');
        if (scenario === 'missing-token') await writeFile(join(credentialHome, 'config.json'), JSON.stringify({
            lastLoggedInUser: { host: 'github.com', login: 'active' }, copilotTokens: { 'github.com:other': 'gho_other' } }));
        service = new CopilotSDKService({ transformTransport: 'direct' });
        expect(await service.isTransformAvailable({ model: 'gpt-5.4-mini' })).toMatchObject({ available: false, errorCode: 'DIRECT_CREDENTIAL_UNAVAILABLE' });
        expect(await service.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ errorCode: 'DIRECT_CREDENTIAL_UNAVAILABLE' });
        expect(requests()).toHaveLength(0); expect(runtime.load).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
    });
    it('generates a Luna title with default direct credentials stored only in authTokens', async () => {
        await writeFile(join(credentialHome, 'config.json'), JSON.stringify({
            lastLoggedInUser: { host: 'https://github.com', login: 'active' },
            authTokens: { 'https://github.com:active:github': { token: 'gho_fixture' } },
        }));
        await fixture.close();
        fixture = await startCopilotFixture(responsesFixture('gpt-6-luna', 'Software Release Preparation'));
        service = new CopilotSDKService({ transformTransport: 'direct' });
        expect(await service.isTransformAvailable({ model: 'gpt-6-luna' })).toEqual({ available: true });
        service.dispose();
        service = new CopilotSDKService({ transformTransport: 'direct', direct: { credential: { source: 'cli-config', account: 'active-cli-account' }, ...fixture.endpoint } });
        expect(await service.transform('Generate a short title for preparing a software release', { model: 'gpt-6-luna' }))
            .toMatchObject({ success: true, text: 'Software Release Preparation', effectiveModel: 'gpt-6-luna' });
        expect(requests().map(call => [call.path, call.authorization])).toEqual([['/models', 'Bearer gho_fixture'], ['/responses', 'Bearer gho_fixture']]);
        expect(runtime.load).not.toHaveBeenCalled(); expect(runtime.create).not.toHaveBeenCalled();
    });
    it('SDK selection delegates through the established runner and sendMessage path', async () => {
        service = new CopilotSDKService({ transformTransport: 'sdk' });
        const send = vi.spyOn(service, 'sendMessage').mockResolvedValue({ success: true, response: 'sdk answer', effectiveModel: 'sdk-model' });
        expect(await service.transform('prompt', { model: 'sdk-model' })).toMatchObject({ success: true, text: 'sdk answer', effectiveModel: 'sdk-model' });
        expect(send).toHaveBeenCalledOnce(); expect(send.mock.calls[0][0]).toMatchObject({ prompt: 'prompt', model: 'sdk-model', loadDefaultMcpConfig: false });
    });
    it('agent availability remains on the SDK even when direct readiness works', async () => {
        direct(); expect((await service!.isTransformAvailable({ model: 'gpt-5.4-mini' })).available).toBe(true);
        expect((await service!.isAvailable()).available).toBe(false); expect(runtime.load).toHaveBeenCalled();
    });
    it('disposal stops direct transforms and readiness', async () => {
        direct(); service!.dispose();
        expect(await service!.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ success: false, errorCode: 'DIRECT_CANCELLED' });
        expect((await service!.isTransformAvailable({ model: 'gpt-5.4-mini' })).available).toBe(false); expect(requests()).toHaveLength(0);
    });
    it('ignores removed CoC env configuration and applies the explicit Admin transport', async () => {
        vi.stubEnv('COC_COPILOT_TRANSFORM_TRANSPORT', 'direct');
        vi.stubEnv('COC_COPILOT_CREDENTIAL_SOURCE', 'invalid');
        service = new CopilotSDKService();
        const send = vi.spyOn(service, 'sendMessage').mockResolvedValue({ success: true, response: 'sdk' });
        expect(await service.transform('prompt')).toMatchObject({ success: true, text: 'sdk' });
        service.configureTransformTransport('direct');
        expect(await service.transform('prompt', { model: 'gpt-5.4-mini' })).toMatchObject({ errorCode: 'DIRECT_CREDENTIAL_UNAVAILABLE' });
        expect(send).toHaveBeenCalledOnce();
        service.configureTransformTransport('sdk');
        expect(await service.transform('prompt')).toMatchObject({ success: true, text: 'sdk' });
    });
    it('shared service mocks implement independent explicit transform readiness', async () => {
        const mock = createMockSDKService({ available: false }, vi.fn);
        expect(await mock.service.isTransformAvailable()).toEqual({ available: false });
        expect(mock.mockIsTransformAvailable).toHaveBeenCalledOnce(); expect(mock.mockIsAvailable).not.toHaveBeenCalled();
    });
});
