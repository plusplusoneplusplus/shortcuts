/** Verifies the E2E boot config preserves its unrelated UI overrides. */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_CONFIG, resolveConfig } from '../../src/config';
import { buildRuntimeFeatures } from '../../src/server/config/runtime-config-handler';
import { buildRuntimeFeatureFlags } from '@plusplusoneplusplus/coc-shared/coc';
import { E2E_SERVER_CONFIG_YAML } from '../e2e/fixtures/e2e-server-config';

describe('E2E server boot config', () => {
    it('resolves the UI overrides the Playwright suite targets', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cfg-'));
        const configPath = path.join(dir, 'config.yaml');
        try {
            fs.writeFileSync(configPath, E2E_SERVER_CONFIG_YAML);
            const resolved = resolveConfig(configPath);
            const runtime = buildRuntimeFeatures(resolved);

            // Graduated layout settings never enter the runtime payload.
            expect(runtime).not.toHaveProperty('remoteShellEnabled');
            expect(runtime).not.toHaveProperty('splitWorkspacePanelEnabled');

            // The review chat lens reroutes unpinned commit/PR chat away from the
            // inline commit-chat-panel that commit-chat-binding.spec.ts asserts,
            // so it stays off at boot (commit-chat-lens.spec.ts re-enables it live).
            expect(runtime.commitChatLensEnabled).toBe(false);

            // The effort-tier selector graduated to default-on, but it replaces the
            // model-picker chip / model control that ai-actions.spec.ts and
            // commit-chat-lens.spec.ts assert. Pin it off so the suite keeps
            // exercising the model-picker UI it targets.
            expect(resolved.effortLevels.enabled).toBe(false);
            expect(buildRuntimeFeatureFlags(resolved).effortLevelsEnabled).toBe(false);

            // The pin is a targeted override — other feature defaults (deep-merged
            // from DEFAULT_CONFIG) must survive, e.g. projectsShell.
            expect(resolved.features.projectsShell).toBe(DEFAULT_CONFIG.features.projectsShell);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
