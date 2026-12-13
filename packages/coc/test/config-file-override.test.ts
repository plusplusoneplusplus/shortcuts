/**
 * `coc serve --data-dir <dir>` / `--config <file>` and the desktop server's
 * COC_DESKTOP_DATA_DIR point the whole process at that data dir's config file,
 * so settings saved there never rewrite the real ~/.coc/config.yaml.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import {
    COC_DIR,
    CONFIG_FILE_NAME,
    configFilePathForDataDir,
    getConfigFilePath,
    getResolvedConfigWithSource,
    loadConfigFile,
    setConfigFilePathOverride,
} from '../src/config';
import { RuntimeConfigService } from '../src/config/runtime-config-service';
import { resolveServeConfigPath } from '../src/commands/serve';

let tmp: string;

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-config-override-'));
});

afterEach(() => {
    setConfigFilePathOverride(undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('config file override', () => {
    it('defaults to ~/.coc/config.yaml and follows the override', () => {
        expect(getConfigFilePath()).toBe(path.join(os.homedir(), COC_DIR, CONFIG_FILE_NAME));
        const override = path.join(tmp, 'config.yaml');
        setConfigFilePathOverride(override);
        expect(getConfigFilePath()).toBe(override);
        setConfigFilePathOverride(undefined);
        expect(getConfigFilePath()).toBe(path.join(os.homedir(), COC_DIR, CONFIG_FILE_NAME));
    });

    it('reads, reports and writes the data dir config file only', async () => {
        const dataDirConfig = configFilePathForDataDir(tmp);
        fs.writeFileSync(dataDirConfig, 'model: from-data-dir\n');
        setConfigFilePathOverride(dataDirConfig);

        expect(loadConfigFile()?.model).toBe('from-data-dir');
        expect(getResolvedConfigWithSource().configFilePath).toBe(dataDirConfig);

        const service = new RuntimeConfigService();
        expect(service.configPath).toBe(dataDirConfig);
        await service.updateConfig({ 'features.projectsShell': true } as never);
        expect(fs.readFileSync(dataDirConfig, 'utf8')).toContain('projectsShell: true');
    });
});

describe('resolveServeConfigPath', () => {
    it('prefers --config, then <data-dir>/config.yaml, else the default', () => {
        const file = path.join(tmp, 'custom.yaml');
        expect(resolveServeConfigPath({ config: file, dataDir: tmp })).toBe(file);
        expect(resolveServeConfigPath({ dataDir: tmp })).toBe(path.join(tmp, 'config.yaml'));
        expect(resolveServeConfigPath({ dataDir: '~/coc-test-x' })).toBe(path.join(os.homedir(), 'coc-test-x', 'config.yaml'));
        expect(resolveServeConfigPath({})).toBeUndefined();
    });
});
