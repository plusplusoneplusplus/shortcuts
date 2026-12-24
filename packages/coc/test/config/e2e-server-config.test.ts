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

            // The effort-tier selector graduated to default-on, but it replaces the
            // model-picker chip / model control that ai-actions.spec.ts and
            // commit-chat-lens.spec.ts assert. Pin it off so the suite keeps
            // exercising the model-picker UI it targets.
            expect(resolved.effortLevels.enabled).toBe(false);
            expect(buildRuntimeFeatureFlags(resolved).effortLevelsEnabled).toBe(false);

            // Most specs drive the classic look; the new look's specs turn it on.
            expect(resolved.features.projectsShell).toBe(false);

            // The pins are targeted: other feature defaults must survive.
            expect({ ...resolved.features, projectsShell: DEFAULT_CONFIG.features.projectsShell }).toEqual(DEFAULT_CONFIG.features);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
