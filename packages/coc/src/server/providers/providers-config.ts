/**
 * Reads ~/.coc/providers.json, the stored provider credentials. coc-server
 * writes it (`rust/server/src/services/setting_keys.rs` in coc-native).
 */

import * as fs from 'fs/promises';
import * as path from 'path';

// ============================================================================
// Types
// ============================================================================

export interface ProvidersFileConfig {
    providers: {
        github?: { token: string };
        ado?: { orgUrl: string };
        tavily?: { apiKey: string };
    };
}

// ============================================================================
// Helpers
// ============================================================================

const PROVIDERS_FILE = 'providers.json';

// ============================================================================
// API
// ============================================================================

/**
 * Read providers config from <dataDir>/providers.json.
 * Returns empty config if the file is absent or unparseable.
 */
export async function readProvidersConfig(dataDir: string): Promise<ProvidersFileConfig> {
    const filePath = path.join(dataDir, PROVIDERS_FILE);
    try {
        const raw = await fs.readFile(filePath, 'utf8');
        return JSON.parse(raw) as ProvidersFileConfig;
    } catch {
        return { providers: {} };
    }
}
