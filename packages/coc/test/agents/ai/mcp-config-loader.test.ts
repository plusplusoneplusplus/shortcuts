/**
 * Comprehensive tests for loading MCP server configuration from global and workspace files.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
    getMcpConfigPath,
    getWorkspaceMcpConfigPath,
    loadDefaultMcpConfig,
    loadWorkspaceMcpConfig,
    loadEffectiveMcpConfig,
    mergeMcpConfigs,
    clearMcpConfigCache,
    mcpConfigExists,
    getCachedMcpConfig,
    setHomeDirectoryOverride,
    MCPConfigFile,
    VSCodeMCPConfigFile
} from '../../../src/agents';
import { MCPServerConfig, MCPLocalServerConfig, MCPRemoteServerConfig } from '../../../src/agents';

describe('MCP Config Loader', () => {
    let tempDir: string;
    let mockCopilotDir: string;
    let mockConfigPath: string;
    let workspaceDir: string;
    let workspaceConfigPath: string;

    beforeEach(() => {
        // Create a temp directory for testing
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-test-'));
        mockCopilotDir = path.join(tempDir, '.copilot');
        mockConfigPath = path.join(mockCopilotDir, 'mcp-config.json');
        workspaceDir = path.join(tempDir, 'workspace');
        workspaceConfigPath = path.join(workspaceDir, '.vscode', 'mcp.json');

        setHomeDirectoryOverride(tempDir);

        clearMcpConfigCache();
    });

    afterEach(() => {
        setHomeDirectoryOverride(null);

        // Clean up temp directory
        if (fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }

        clearMcpConfigCache();
    });

    describe('getMcpConfigPath', () => {
        it('returns the correct config path', () => {
            const configPath = getMcpConfigPath();
            expect(configPath).toBe(path.join(tempDir, '.copilot', 'mcp-config.json'));
        });
    });

    describe('mcpConfigExists', () => {
        it('returns true when config file exists', () => {
            fs.mkdirSync(mockCopilotDir, { recursive: true });
            fs.writeFileSync(mockConfigPath, '{}');

            expect(mcpConfigExists()).toBe(true);
        });
    });

    describe('loadDefaultMcpConfig', () => {
        describe('when config file does not exist', () => {
            it('returns success with empty mcpServers', () => {
                const result = loadDefaultMcpConfig();

                expect(result.success).toBe(true);
                expect(result.mcpServers).toEqual({});
                expect(result.fileExists).toBe(false);
                expect(result.error).toBeUndefined();
            });

            it('returns the correct config path', () => {
                const result = loadDefaultMcpConfig();
                expect(result.configPath).toBe(mockConfigPath);
            });
        });

        describe('when config file exists', () => {
            it('loads a valid config with local server', () => {
                const config: MCPConfigFile = {
                    mcpServers: {
                        'local-server': {
                            type: 'local',
                            command: 'my-mcp-server',
                            args: ['--port', '8080'],
                            tools: ['*']
                        } as MCPLocalServerConfig
                    }
                };

                fs.mkdirSync(mockCopilotDir, { recursive: true });
                fs.writeFileSync(mockConfigPath, JSON.stringify(config));

                const result = loadDefaultMcpConfig();

                expect(result.success).toBe(true);
                expect(result.fileExists).toBe(true);
                expect(Object.keys(result.mcpServers)).toHaveLength(1);
                expect(result.mcpServers['local-server']).toEqual(config.mcpServers!['local-server']);
            });
        });

        describe('when config file is invalid', () => {
            it('returns error for invalid JSON', () => {
                fs.mkdirSync(mockCopilotDir, { recursive: true });
                fs.writeFileSync(mockConfigPath, 'not valid json {{{');

                const result = loadDefaultMcpConfig();

                expect(result.success).toBe(false);
                expect(result.fileExists).toBe(true);
                expect(result.mcpServers).toEqual({});
                expect(result.error).toContain('Failed to parse MCP config');
            });
        });

        describe('caching behavior', () => {
            it('caches the result after first load', () => {
                const config: MCPConfigFile = {
                    mcpServers: {
                        'server1': {
                            type: 'sse',
                            url: 'http://localhost:8000/sse',
                            tools: ['*']
                        } as MCPRemoteServerConfig
                    }
                };

                fs.mkdirSync(mockCopilotDir, { recursive: true });
                fs.writeFileSync(mockConfigPath, JSON.stringify(config));

                // First load
                const result1 = loadDefaultMcpConfig();
                expect(result1.success).toBe(true);

                // Modify the file
                const newConfig: MCPConfigFile = {
                    mcpServers: {
                        'server2': {
                            type: 'http',
                            url: 'http://localhost:9000',
                            tools: ['*']
                        } as MCPRemoteServerConfig
                    }
                };
                fs.writeFileSync(mockConfigPath, JSON.stringify(newConfig));

                // Second load should return cached result
                const result2 = loadDefaultMcpConfig();
                expect(result2.mcpServers).toHaveProperty('server1');
                expect(result2.mcpServers).not.toHaveProperty('server2');
            });

            it('reloads when forceReload is true', () => {
                const config: MCPConfigFile = {
                    mcpServers: {
                        'server1': {
                            type: 'sse',
                            url: 'http://localhost:8000/sse',
                            tools: ['*']
                        } as MCPRemoteServerConfig
                    }
                };

                fs.mkdirSync(mockCopilotDir, { recursive: true });
                fs.writeFileSync(mockConfigPath, JSON.stringify(config));

                // First load
                loadDefaultMcpConfig();

                // Modify the file
                const newConfig: MCPConfigFile = {
                    mcpServers: {
                        'server2': {
                            type: 'http',
                            url: 'http://localhost:9000',
                            tools: ['*']
                        } as MCPRemoteServerConfig
                    }
                };
                fs.writeFileSync(mockConfigPath, JSON.stringify(newConfig));

                // Force reload
                const result = loadDefaultMcpConfig(true);
                expect(result.mcpServers).toHaveProperty('server2');
                expect(result.mcpServers).not.toHaveProperty('server1');
            });
        });
    });

    describe('loadWorkspaceMcpConfig', () => {
        it('loads workspace servers from .vscode/mcp.json', () => {
            const config: VSCodeMCPConfigFile = {
                servers: {
                    'workspace-server': {
                        type: 'local',
                        command: 'workspace-mcp',
                        args: ['--flag'],
                        env: { KEY: 'value' },
                        tools: ['*'],
                    } as MCPLocalServerConfig,
                },
            };

            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });
            fs.writeFileSync(workspaceConfigPath, JSON.stringify(config));

            const result = loadWorkspaceMcpConfig(workspaceDir);

            expect(result.success).toBe(true);
            expect(result.fileExists).toBe(true);
            expect(result.mcpServers).toEqual(config.servers);
        });

        it('uses a path-keyed cache across workspace directories', () => {
            const workspaceDir1 = path.join(tempDir, 'workspace-1');
            const workspaceDir2 = path.join(tempDir, 'workspace-2');
            const workspaceConfigPath1 = getWorkspaceMcpConfigPath(workspaceDir1);
            const workspaceConfigPath2 = getWorkspaceMcpConfigPath(workspaceDir2);

            fs.mkdirSync(path.dirname(workspaceConfigPath1), { recursive: true });
            fs.mkdirSync(path.dirname(workspaceConfigPath2), { recursive: true });
            fs.writeFileSync(workspaceConfigPath1, JSON.stringify({
                servers: {
                    one: { command: 'server-one' },
                },
            }));
            fs.writeFileSync(workspaceConfigPath2, JSON.stringify({
                servers: {
                    two: { command: 'server-two' },
                },
            }));

            const result1 = loadWorkspaceMcpConfig(workspaceDir1);
            const result2 = loadWorkspaceMcpConfig(workspaceDir2);
            fs.writeFileSync(workspaceConfigPath1, JSON.stringify({
                servers: {
                    changed: { command: 'changed-server' },
                },
            }));
            const cachedResult1 = loadWorkspaceMcpConfig(workspaceDir1);

            expect(result1.mcpServers).toHaveProperty('one');
            expect(result2.mcpServers).toHaveProperty('two');
            expect(cachedResult1.mcpServers).toHaveProperty('one');
            expect(cachedResult1.mcpServers).not.toHaveProperty('changed');
            expect(getCachedMcpConfig(workspaceConfigPath1)?.mcpServers).toHaveProperty('one');
            expect(getCachedMcpConfig(workspaceConfigPath2)?.mcpServers).toHaveProperty('two');
        });
    });

    describe('mergeMcpConfigs', () => {
        const defaultServers: Record<string, MCPServerConfig> = {
            'default-server': {
                type: 'sse',
                url: 'http://localhost:8000/sse',
                tools: ['*']
            } as MCPRemoteServerConfig
        };

        it('merges configs with explicit taking precedence', () => {
            const explicitServers: Record<string, MCPServerConfig> = {
                'explicit-server': {
                    type: 'http',
                    url: 'http://localhost:9000',
                    tools: ['tool1']
                } as MCPRemoteServerConfig
            };

            const result = mergeMcpConfigs(defaultServers, explicitServers);

            expect(Object.keys(result)).toHaveLength(2);
            expect(result['default-server']).toEqual(defaultServers['default-server']);
            expect(result['explicit-server']).toEqual(explicitServers['explicit-server']);
        });
    });

    describe('loadEffectiveMcpConfig', () => {
        it('loads global and workspace configs and applies explicit precedence', () => {
            fs.mkdirSync(mockCopilotDir, { recursive: true });
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });
            fs.writeFileSync(mockConfigPath, JSON.stringify({
                mcpServers: {
                    shared: { type: 'local', command: 'global-shared' },
                    globalOnly: { type: 'local', command: 'global-only' },
                },
            }));
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({
                servers: {
                    shared: { type: 'local', command: 'workspace-shared' },
                    workspaceOnly: { type: 'local', command: 'workspace-only' },
                },
            }));

            const result = loadEffectiveMcpConfig({
                workingDirectory: workspaceDir,
                explicitMcpServers: {
                    shared: { type: 'local', command: 'explicit-shared' } as MCPLocalServerConfig,
                },
            });

            expect(result.success).toBe(true);
            expect(result.mcpServers['globalOnly']).toEqual({ type: 'local', command: 'global-only', tools: ['*'] });
            expect(result.mcpServers['workspaceOnly']).toEqual({ type: 'local', command: 'workspace-only', tools: ['*'] });
            expect(result.mcpServers['shared']).toEqual({ type: 'local', command: 'explicit-shared' });
        });

        it('does not load file sources when default MCP loading is disabled', () => {
            fs.mkdirSync(mockCopilotDir, { recursive: true });
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });
            fs.writeFileSync(mockConfigPath, JSON.stringify({
                mcpServers: {
                    global: { type: 'local', command: 'global' },
                },
            }));
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({
                servers: {
                    workspace: { type: 'local', command: 'workspace' },
                },
            }));

            const result = loadEffectiveMcpConfig({
                workingDirectory: workspaceDir,
                loadDefaultMcpConfig: false,
                explicitMcpServers: {
                    explicit: { type: 'local', command: 'explicit' } as MCPLocalServerConfig,
                },
            });

            expect(result.mcpServers).toEqual({
                explicit: { type: 'local', command: 'explicit' },
            });
        });

        it('force reload bypasses cached global and workspace configs', () => {
            fs.mkdirSync(mockCopilotDir, { recursive: true });
            fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });
            fs.writeFileSync(mockConfigPath, JSON.stringify({
                mcpServers: {
                    globalOld: { type: 'local', command: 'global-old' },
                },
            }));
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({
                servers: {
                    workspaceOld: { type: 'local', command: 'workspace-old' },
                },
            }));

            const first = loadEffectiveMcpConfig({ workingDirectory: workspaceDir });
            expect(first.mcpServers).toHaveProperty('globalOld');
            expect(first.mcpServers).toHaveProperty('workspaceOld');

            fs.writeFileSync(mockConfigPath, JSON.stringify({
                mcpServers: {
                    globalNew: { type: 'local', command: 'global-new' },
                },
            }));
            fs.writeFileSync(workspaceConfigPath, JSON.stringify({
                servers: {
                    workspaceNew: { type: 'local', command: 'workspace-new' },
                },
            }));

            const cached = loadEffectiveMcpConfig({ workingDirectory: workspaceDir });
            expect(cached.mcpServers).toHaveProperty('globalOld');
            expect(cached.mcpServers).toHaveProperty('workspaceOld');

            const reloaded = loadEffectiveMcpConfig({ workingDirectory: workspaceDir, forceReload: true });
            expect(reloaded.mcpServers).toHaveProperty('globalNew');
            expect(reloaded.mcpServers).toHaveProperty('workspaceNew');
            expect(reloaded.mcpServers).not.toHaveProperty('globalOld');
            expect(reloaded.mcpServers).not.toHaveProperty('workspaceOld');
        });
    });

    describe('clearMcpConfigCache', () => {
        it('clears the cached config', () => {
            const config: MCPConfigFile = {
                mcpServers: {
                    'server': {
                        type: 'sse',
                        url: 'http://localhost:8000/sse',
                        tools: ['*']
                    } as MCPRemoteServerConfig
                }
            };

            fs.mkdirSync(mockCopilotDir, { recursive: true });
            fs.writeFileSync(mockConfigPath, JSON.stringify(config));

            // Load to populate cache
            loadDefaultMcpConfig();
            expect(getCachedMcpConfig()).not.toBeNull();

            clearMcpConfigCache();
            expect(getCachedMcpConfig()).toBeNull();
        });
    });
});
