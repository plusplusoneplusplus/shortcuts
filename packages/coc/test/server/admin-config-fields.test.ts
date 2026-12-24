/**
 * Verifies that ADMIN_CONFIG_FIELDS covers every expected key, that validators
 * accept valid values and reject invalid ones, and that apply() correctly
 * mutates a CLIConfig object.
 */

import { describe, it, expect } from 'vitest';
import { ADMIN_SETTING_KEYS as ADMIN_EDITABLE_KEYS } from '@plusplusoneplusplus/coc-native';
import { ADMIN_CONFIG_FIELDS } from '../helpers/config-rules';
import type { AdminConfigFieldSpec } from '../helpers/config-rules';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

// ── helpers ──────────────────────────────────────────────────────────────────

function fieldFor(key: string): AdminConfigFieldSpec {
    const f = ADMIN_CONFIG_FIELDS.find(f => f.key === key);
    if (!f) throw new Error(`No field registered for key: ${key}`);
    return f;
}

// ── registry shape ────────────────────────────────────────────────────────────

describe('ADMIN_EDITABLE_KEYS', () => {
    it('contains no duplicate keys', () => {
        const seen = new Set<string>();
        for (const k of ADMIN_EDITABLE_KEYS) {
            expect(seen.has(k), `duplicate key: ${k}`).toBe(false);
            seen.add(k);
        }
    });
});

// ── validate() ────────────────────────────────────────────────────────────────

describe('validate()', () => {
    describe('model', () => {
        it('rejects empty string', () => {
            expect(fieldFor('model').validate('')).toMatch(/non-empty/);
        });
    });

    describe('parallel', () => {
        it('rejects zero', () => {
            expect(fieldFor('parallel').validate(0)).toMatch(/greater than 0/);
        });
    });

    describe('idleTimeout', () => {
        it('rejects zero — blank means default, not "disabled"', () => {
            expect(fieldFor('idleTimeout').validate(0)).toMatch(/greater than 0/);
        });
    });

    describe('toolCompactness', () => {
        it('rejects 4', () => {
            expect(fieldFor('toolCompactness').validate(4)).toMatch(/0, 1, 2, or 3/);
        });
        it('rejects float', () => {
            expect(fieldFor('toolCompactness').validate(1.5)).toMatch(/0, 1, 2, or 3/);
        });
    });

    describe('serve.serverName', () => {
        it('accepts string of exactly 64 chars', () => {
            expect(fieldFor('serve.serverName').validate('a'.repeat(64))).toBeUndefined();
        });
        it('rejects string of 65 chars', () => {
            expect(fieldFor('serve.serverName').validate('a'.repeat(65))).toMatch(/64 characters/);
        });
    });

    describe('chat.followUpSuggestions.count', () => {
        it('accepts 1', () => {
            expect(fieldFor('chat.followUpSuggestions.count').validate(1)).toBeUndefined();
        });
        it('accepts 5', () => {
            expect(fieldFor('chat.followUpSuggestions.count').validate(5)).toBeUndefined();
        });
        it('rejects 0', () => {
            expect(fieldFor('chat.followUpSuggestions.count').validate(0)).toMatch(/1 and 5/);
        });
        it('rejects 6', () => {
            expect(fieldFor('chat.followUpSuggestions.count').validate(6)).toMatch(/1 and 5/);
        });
        it('rejects float', () => {
            expect(fieldFor('chat.followUpSuggestions.count').validate(2.5)).toMatch(/1 and 5/);
        });
    });

    describe('dreams.idleCheckIntervalMs', () => {
        it('rejects non-integers', () => {
            expect(fieldFor('dreams.idleCheckIntervalMs').validate(1.5)).toMatch(/positive integer/);
        });
    });

    describe('agentProviderRouting.auto', () => {
        it('accepts a valid auto routing profile', () => {
            expect(fieldFor('agentProviderRouting.auto').validate({
                rules: [
                    {
                        provider: 'claude',
                        enabled: true,
                        minimumRemainingPercent: 33,
                        weeklyGuard: { enabled: true, minimumRemainingPercent: 33 },
                    },
                ],
                fallbackProvider: 'copilot',
            })).toBeUndefined();
        });

        it('rejects invalid rule provider values', () => {
            expect(fieldFor('agentProviderRouting.auto').validate({
                rules: [{ provider: 'openai' }],
            })).toMatch(/provider must be one of/);
        });

        it('rejects invalid threshold values', () => {
            expect(fieldFor('agentProviderRouting.auto').validate({
                rules: [{ provider: 'copilot', minimumRemainingPercent: 101 }],
            })).toMatch(/between 0 and 100/);
        });

        it('rejects invalid weekly guard threshold values', () => {
            expect(fieldFor('agentProviderRouting.auto').validate({
                rules: [{ provider: 'copilot', weeklyGuard: { minimumRemainingPercent: -1 } }],
            })).toMatch(/between 0 and 100/);
        });
    });
});

// ── apply() ───────────────────────────────────────────────────────────────────

describe('apply()', () => {
    describe('serve.serverName', () => {
        it('deletes serverName when empty string', () => {
            const cfg: CLIConfig = { serve: { serverName: 'old' } };
            fieldFor('serve.serverName').apply(cfg, '');
            expect(cfg.serve?.serverName).toBeUndefined();
        });
    });

    describe('chat.followUpSuggestions.enabled', () => {
        it('updates existing nested value', () => {
            const cfg: CLIConfig = { chat: { followUpSuggestions: { enabled: true } } };
            fieldFor('chat.followUpSuggestions.enabled').apply(cfg, false);
            expect(cfg.chat?.followUpSuggestions?.enabled).toBe(false);
        });
    });
});

// ── field runtime metadata ──

describe('admin field runtime', () => {
    const runtimeOf = (key: string) => ADMIN_CONFIG_FIELDS.find(f => f.key === key)?.runtime;

    it('terminal.enabled and mcpOauth.enabled need a restart', () => {
        expect(runtimeOf('terminal.enabled')).toBe('restartRequired');
        expect(runtimeOf('mcpOauth.enabled')).toBe('restartRequired');
    });
});
