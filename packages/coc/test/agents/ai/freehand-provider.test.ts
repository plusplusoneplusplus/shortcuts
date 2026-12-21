import { describe, it, expect, afterEach } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { createFreehandSpec, parseFreehandModels, registerFreehandSDKService, FREEHAND_PATH_ENV } from '../../../src/agents/acp/freehand-provider';
import { AcpSDKService } from '../../../src/agents/acp/acp-sdk-service';
import { sdkServiceRegistry, FREEHAND_PROVIDER } from '../../../src/agents/sdk-service-registry';
import { resolveModelForProvider } from '../../../src/agents/provider-model-resolver';

describe('parseFreehandModels', () => {
    it('reads bare slugs and slugs with display names', () => {
        expect(parseFreehandModels('gpt-6-astra  (GPT-6 Astra)\nclaude-opus-5-5\n\n')).toEqual([
            { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
            { id: 'claude-opus-5-5', name: 'claude-opus-5-5' },
        ]);
    });

    it('handles CRLF output and ignores unparseable lines', () => {
        expect(parseFreehandModels('m1\r\nnot a model line here\r\nm2  (Two)\r\n')).toEqual([
            { id: 'm1', name: 'm1' },
            { id: 'm2', name: 'Two' },
        ]);
    });
});

describe('createFreehandSpec', () => {
    const original = process.env[FREEHAND_PATH_ENV];
    afterEach(() => {
        if (original === undefined) delete process.env[FREEHAND_PATH_ENV];
        else process.env[FREEHAND_PATH_ENV] = original;
    });

    it('puts model and effort flags before the acp subcommand', () => {
        const spec = createFreehandSpec('freehand');
        const args = spec.args as (launch: object) => string[];
        expect(args({})).toEqual(['acp']);
        expect(args({ model: 'gpt-6-astra', reasoningEffort: 'high' })).toEqual(['--model', 'gpt-6-astra', '--effort', 'high', 'acp']);
    });

    it('uses the freehand command, overridable by env', () => {
        delete process.env[FREEHAND_PATH_ENV];
        expect(createFreehandSpec().command).toBe('freehand');
        process.env[FREEHAND_PATH_ENV] = path.join(os.tmpdir(), 'custom-freehand');
        expect(createFreehandSpec().command).toBe(path.join(os.tmpdir(), 'custom-freehand'));
        expect(createFreehandSpec().provider).toBe(FREEHAND_PROVIDER);
    });

    it('returns no models when `freehand models` fails', async () => {
        const spec = createFreehandSpec(path.join(os.tmpdir(), 'no-such-freehand'));
        await expect(spec.listModels!()).resolves.toEqual([]);
    });

    it('reports a missing install with the install hint', async () => {
        const result = await new AcpSDKService(createFreehandSpec(path.join(os.tmpdir(), 'no-such-freehand'))).isAvailable();
        expect(result.available).toBe(false);
        expect(result.error).toContain('freehand-ai');
    });
});

describe('Freehand registration and model resolution', () => {
    it('registers under the freehand provider key', () => {
        const svc = registerFreehandSDKService();
        expect(sdkServiceRegistry.get(FREEHAND_PROVIDER)).toBe(svc);
        sdkServiceRegistry.unregister(FREEHAND_PROVIDER);
    });

    it('accepts any model id and treats default ids as the CLI default', () => {
        expect(resolveModelForProvider(FREEHAND_PROVIDER, 'gpt-6-astra')).toMatchObject({ model: 'gpt-6-astra', coerced: false });
        expect(resolveModelForProvider(FREEHAND_PROVIDER, 'freehand-default').model).toBeUndefined();
    });
});
