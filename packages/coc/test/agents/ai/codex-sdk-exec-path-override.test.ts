/**
 * Wiring coverage: Codex turns run on `codex app-server`, which CoC launches
 * itself. The CodexSDKService must spawn the resolved native binary directly,
 * so packaged desktop builds use the unpacked binary instead of the unspawnable
 * `app.asar` path.
 *
 * The resolver itself is covered by test/codex-exec-path.test.ts; here we mock it
 * to a fixed value and assert the turn client's spawn spec uses it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const FAKE_OVERRIDE = '/Applications/CoC.app/Contents/Resources/app.asar.unpacked/codex';

vi.mock('../../../src/agents/codex-exec-path', () => ({
    resolveCodexExecutablePath: () => FAKE_OVERRIDE,
}));

import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { CodexAppServerClient } from '@plusplusoneplusplus/coc-native';

describe('CodexSDKService codex binary wiring', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
    });

    it('launches app-server turn clients with the resolved native binary', () => {
        svc = new CodexSDKService();
        const client = (svc as unknown as { createAppServerClient(o?: unknown): CodexAppServerClient }).createAppServerClient();
        expect(client).toBeInstanceOf(CodexAppServerClient);
        const spec = (client as unknown as { resolveSpawn: () => { command: string; prefixArgs: string[] } }).resolveSpawn();
        expect(spec).toEqual({ command: FAKE_OVERRIDE, prefixArgs: [] });
    });
});
