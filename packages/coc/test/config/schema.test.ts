/**
 * Tests for what a config file may hold (validateConfigFile).
 */

import { describe, it, expect } from 'vitest';
import { validateConfigFile as validateConfigWithSchema } from '@plusplusoneplusplus/coc-native';
import { CLIConfigSchema } from '../helpers/config-rules';

describe('CLIConfigSchema', () => {
    // ========================================================================
    // Valid configs
    // ========================================================================

    it('validates empty config (all fields optional)', () => {
        const result = CLIConfigSchema.parse({});
        expect(result).toEqual({});
    });

    it('validates full valid config', () => {
        const config = {
            model: 'gpt-4',
            parallel: 10,
            output: 'json' as const,
            approvePermissions: true,
            mcpConfig: '/path/to/mcp.yaml',
            timeout: 300,
            persist: false,
            serve: {
                port: 8080,
                host: '0.0.0.0',
                dataDir: '/data',
                theme: 'dark' as const,
            },
        };
        const result = CLIConfigSchema.parse(config);
        expect(result).toEqual(config);
    });

    it('validates all output formats', () => {
        for (const fmt of ['table', 'json', 'csv', 'markdown']) {
            const result = CLIConfigSchema.parse({ output: fmt });
            expect(result.output).toBe(fmt);
        }
    });

    it('validates all serve themes', () => {
        for (const theme of ['auto', 'light', 'dark']) {
            const result = CLIConfigSchema.parse({ serve: { theme } });
            expect(result.serve?.theme).toBe(theme);
        }
    });

    it('validates port at boundary values', () => {
        expect(CLIConfigSchema.parse({ serve: { port: 1 } }).serve?.port).toBe(1);
        expect(CLIConfigSchema.parse({ serve: { port: 65535 } }).serve?.port).toBe(65535);
    });

    // ========================================================================
    // Invalid configs - parallel
    // ========================================================================

    it('rejects zero parallel', () => {
        expect(() => CLIConfigSchema.parse({ parallel: 0 }))
            .toThrow();
    });

    it('rejects decimal parallel', () => {
        expect(() => CLIConfigSchema.parse({ parallel: 5.5 }))
            .toThrow();
    });

    // ========================================================================
    // Invalid configs - timeout
    // ========================================================================

    it('rejects zero timeout', () => {
        expect(() => CLIConfigSchema.parse({ timeout: 0 }))
            .toThrow();
    });

    // ========================================================================
    // idleTimeout
    // ========================================================================

    it('rejects zero or negative idleTimeout', () => {
        expect(() => CLIConfigSchema.parse({ idleTimeout: 0 })).toThrow();
        expect(() => CLIConfigSchema.parse({ idleTimeout: -1 })).toThrow();
    });

    // ========================================================================
    // Invalid configs - serve
    // ========================================================================

    it('rejects zero port', () => {
        expect(() => CLIConfigSchema.parse({ serve: { port: 0 } }))
            .toThrow();
    });

    // ========================================================================
    // Unknown fields (passthrough mode — silently ignored)
    // ========================================================================

    it('accepts unknown top-level fields', () => {
        const result = CLIConfigSchema.parse({ unknownField: true });
        expect(result).toHaveProperty('unknownField', true);
    });

    it('accepts unknown nested fields in serve', () => {
        const result = CLIConfigSchema.parse({ serve: { unknownPort: 8080 } });
        expect((result.serve as Record<string, unknown>)?.unknownPort).toBe(8080);
    });

    // ========================================================================
    // toolCompactness
    // ========================================================================

    it('validates toolCompactness 3', () => {
        const result = CLIConfigSchema.parse({ toolCompactness: 3 });
        expect(result.toolCompactness).toBe(3);
    });

    it('rejects toolCompactness 4', () => {
        expect(() => CLIConfigSchema.parse({ toolCompactness: 4 }))
            .toThrow();
    });

    it('rejects toolCompactness -1', () => {
        expect(() => CLIConfigSchema.parse({ toolCompactness: -1 }))
            .toThrow();
    });

    it('rejects non-integer toolCompactness (1.5)', () => {
        expect(() => CLIConfigSchema.parse({ toolCompactness: 1.5 }))
            .toThrow();
    });

    // ========================================================================
    // chat.followUpSuggestions
    // ========================================================================

    it('validates chat.followUpSuggestions.count in range 1-5', () => {
        for (const count of [1, 3, 5]) {
            const result = CLIConfigSchema.parse({ chat: { followUpSuggestions: { count } } });
            expect(result.chat?.followUpSuggestions?.count).toBe(count);
        }
    });

    it('rejects chat.followUpSuggestions.count = 0', () => {
        expect(() => CLIConfigSchema.parse({ chat: { followUpSuggestions: { count: 0 } } }))
            .toThrow();
    });

    it('rejects chat.followUpSuggestions.count = 6', () => {
        expect(() => CLIConfigSchema.parse({ chat: { followUpSuggestions: { count: 6 } } }))
            .toThrow();
    });
});

describe('validateConfigWithSchema', () => {
    it('throws with formatted error message for invalid input', () => {
        expect(() => validateConfigWithSchema({ parallel: -5 }))
            .toThrow('Invalid config file:');
    });

    it('includes field path in error message', () => {
        expect(() => validateConfigWithSchema({ parallel: -5 }))
            .toThrow('parallel:');
    });

    it('includes nested field path in error message', () => {
        expect(() => validateConfigWithSchema({ serve: { port: -1 } }))
            .toThrow('serve.port:');
    });

    it('reports multiple errors', () => {
        try {
            validateConfigWithSchema({ parallel: -5, timeout: -10 });
            expect.unreachable('Should have thrown');
        } catch (e: unknown) {
            const msg = (e as Error).message;
            expect(msg).toContain('parallel:');
            expect(msg).toContain('timeout:');
        }
    });
});

// ============================================================================
// queue.restartPickupDelayMs schema
// ============================================================================

describe('queue.restartPickupDelayMs schema validation', () => {
    it('accepts restartPickupDelayMs = 0', () => {
        const result = CLIConfigSchema.parse({ queue: { restartPickupDelayMs: 0 } });
        expect(result.queue?.restartPickupDelayMs).toBe(0);
    });
});

describe('auto agent provider routing schema validation', () => {
    it('accepts concrete default providers without the feature flag', () => {
        for (const provider of ['copilot', 'codex', 'claude']) {
            const result = CLIConfigSchema.parse({ defaultProvider: provider });
            expect(result.defaultProvider).toBe(provider);
        }
    });

    it('rejects defaultProvider auto even when the feature flag is enabled', () => {
        expect(() => CLIConfigSchema.parse({ defaultProvider: 'auto' }))
            .toThrow();
        expect(() => CLIConfigSchema.parse({
            defaultProvider: 'auto',
            features: { autoAgentProviderRouting: false },
        })).toThrow();
        expect(() => CLIConfigSchema.parse({
            defaultProvider: 'auto',
            features: { autoAgentProviderRouting: true },
        })).toThrow();
    });

    it('accepts auto routing rules and fallback provider', () => {
        const result = CLIConfigSchema.parse({
            agentProviderRouting: {
                auto: {
                    rules: [
                        {
                            provider: 'claude',
                            enabled: true,
                            minimumRemainingPercent: 33,
                            weeklyGuard: {
                                enabled: true,
                                minimumRemainingPercent: 33,
                            },
                        },
                        {
                            provider: 'copilot',
                            enabled: false,
                            minimumRemainingPercent: 0,
                            weeklyGuard: {
                                enabled: false,
                                minimumRemainingPercent: 100,
                            },
                        },
                    ],
                    fallbackProvider: 'copilot',
                },
            },
        });
        expect(result.agentProviderRouting?.auto?.rules?.[0].provider).toBe('claude');
        expect(result.agentProviderRouting?.auto?.fallbackProvider).toBe('copilot');
    });

    it('rejects invalid auto routing provider values', () => {
        expect(() => CLIConfigSchema.parse({
            agentProviderRouting: {
                auto: {
                    rules: [{ provider: 'openai' }],
                    fallbackProvider: 'copilot',
                },
            },
        })).toThrow();
        expect(() => CLIConfigSchema.parse({
            agentProviderRouting: {
                auto: {
                    fallbackProvider: 'openai',
                },
            },
        })).toThrow();
    });

    it('rejects auto routing percentages outside 0..100', () => {
        expect(() => CLIConfigSchema.parse({
            agentProviderRouting: {
                auto: {
                    rules: [{ provider: 'copilot', minimumRemainingPercent: -1 }],
                },
            },
        })).toThrow();
        expect(() => CLIConfigSchema.parse({
            agentProviderRouting: {
                auto: {
                    rules: [{ provider: 'copilot', weeklyGuard: { minimumRemainingPercent: 101 } }],
                },
            },
        })).toThrow();
    });
});

describe('logging schema validation', () => {
    it('accepts full logging config', () => {
        const config = {
            logging: {
                level: 'debug' as const,
                dir: '~/.coc/logs',
                pretty: 'auto' as const,
                stores: {
                    'ai-service': { level: 'trace' as const, file: true },
                    'coc-service': { level: 'info' as const, file: false },
                },
            },
        };
        const result = CLIConfigSchema.parse(config);
        expect(result.logging?.level).toBe('debug');
        expect(result.logging?.dir).toBe('~/.coc/logs');
        expect(result.logging?.pretty).toBe('auto');
        expect(result.logging?.stores?.['ai-service']?.level).toBe('trace');
        expect(result.logging?.stores?.['ai-service']?.file).toBe(true);
    });

    it('accepts all valid log levels', () => {
        for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
            const result = CLIConfigSchema.parse({ logging: { level } });
            expect(result.logging?.level).toBe(level);
        }
    });

    it('accepts pretty: false', () => {
        const result = CLIConfigSchema.parse({ logging: { pretty: false } });
        expect(result.logging?.pretty).toBe(false);
    });

    it('accepts pretty: "auto"', () => {
        const result = CLIConfigSchema.parse({ logging: { pretty: 'auto' } });
        expect(result.logging?.pretty).toBe('auto');
    });

    it('rejects pretty: "always" (unknown string)', () => {
        expect(() => CLIConfigSchema.parse({ logging: { pretty: 'always' } })).toThrow();
    });

    it('accepts unknown fields inside logging (passthrough)', () => {
        const result = CLIConfigSchema.parse({ logging: { unknownField: true } });
        expect((result.logging as Record<string, unknown>)?.unknownField).toBe(true);
    });

    it('accepts unknown fields inside logging.stores[name] (passthrough)', () => {
        const result = CLIConfigSchema.parse({ logging: { stores: { 'ai-service': { unknownField: true } } } });
        expect((result.logging?.stores?.['ai-service'] as Record<string, unknown>)?.unknownField).toBe(true);
    });

    it('rejects invalid store level', () => {
        expect(() => CLIConfigSchema.parse({ logging: { stores: { 'ai-service': { level: 'verbose' } } } })).toThrow();
    });
});

// ============================================================================
// monitoring.heapCheck schema
// ============================================================================

describe('monitoring.heapCheck schema validation', () => {
    it('accepts full heapCheck config', () => {
        const config = {
            monitoring: {
                heapCheck: {
                    enabled: true,
                    intervalMs: 30000,
                    warnThreshold: 70,
                    criticalThreshold: 85,
                },
            },
        };
        const result = CLIConfigSchema.parse(config);
        expect(result.monitoring?.heapCheck?.enabled).toBe(true);
        expect(result.monitoring?.heapCheck?.intervalMs).toBe(30000);
        expect(result.monitoring?.heapCheck?.warnThreshold).toBe(70);
        expect(result.monitoring?.heapCheck?.criticalThreshold).toBe(85);
    });

    it('rejects non-positive intervalMs', () => {
        expect(() => CLIConfigSchema.parse({ monitoring: { heapCheck: { intervalMs: 0 } } }))
            .toThrow();
    });

    it('rejects decimal intervalMs', () => {
        expect(() => CLIConfigSchema.parse({ monitoring: { heapCheck: { intervalMs: 1.5 } } }))
            .toThrow();
    });

    it('rejects warnThreshold above 100', () => {
        expect(() => CLIConfigSchema.parse({ monitoring: { heapCheck: { warnThreshold: 101 } } }))
            .toThrow();
    });

    it('rejects warnThreshold below 0', () => {
        expect(() => CLIConfigSchema.parse({ monitoring: { heapCheck: { warnThreshold: -1 } } }))
            .toThrow();
    });

    it('accepts warnThreshold at boundary (0 and 100)', () => {
        expect(CLIConfigSchema.parse({ monitoring: { heapCheck: { warnThreshold: 0 } } }).monitoring?.heapCheck?.warnThreshold).toBe(0);
        expect(CLIConfigSchema.parse({ monitoring: { heapCheck: { warnThreshold: 100 } } }).monitoring?.heapCheck?.warnThreshold).toBe(100);
    });

    it('rejects criticalThreshold above 100', () => {
        expect(() => CLIConfigSchema.parse({ monitoring: { heapCheck: { criticalThreshold: 101 } } }))
            .toThrow();
    });
});
