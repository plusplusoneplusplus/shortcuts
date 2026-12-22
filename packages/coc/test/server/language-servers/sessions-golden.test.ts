/**
 * Replays coc-native's `rust/core/tests/fixtures/language_server_sessions`
 * session and manager scenarios (`scenarios.cjs`) through the ported
 * session and manager, and compares with golden.json, which the pre-port
 * TypeScript recorded: every state a session published, every notification
 * it sent, and every handle, closed event and listed state of the manager.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';
import { describe, expect, it, vi } from 'vitest';

const connection = vi.hoisted(() => ({ factory: undefined as undefined | ((options: unknown) => unknown) }));

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        LanguageServerConnection: function FakeConnection(options: unknown) {
            return connection.factory!(options);
        },
    };
});

import { LanguageServerRequestError } from '@plusplusoneplusplus/coc-native';
import { LanguageServerManager } from '../../../src/server/language-servers/manager';
import { writeLanguageServerConfig } from '../../../src/server/language-servers/repository';
import { LanguageServerSession } from '../../../src/server/language-servers/session';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtures = path.join(
    path.resolve(path.dirname(nativeEntry), '..', '..'),
    'rust', 'core', 'tests', 'fixtures', 'language_server_sessions',
);
const golden = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8')) as {
    sessions: { name: string; scenario: unknown; states: string[]; log: unknown[] }[];
    manager: { name: string; scenario: unknown; log: unknown[] }[];
};
const scenarios = createRequire(__filename)(path.join(fixtures, 'scenarios.cjs')) as {
    runSessionScenario: (scenario: unknown, deps: unknown) => Promise<{ states: string[]; log: unknown[] }>;
    runManagerScenario: (scenario: unknown, deps: unknown) => Promise<{ log: unknown[] }>;
};

/** Search-path environments are spelled per platform; compare them on POSIX only. */
function withoutEnv(log: unknown[]): unknown[] {
    if (process.platform !== 'win32') return log;
    return log.map((entry) => {
        if (Array.isArray(entry) && entry[0] === 'created') {
            const { env: _env, ...rest } = entry[2] as Record<string, unknown>;
            return [entry[0], entry[1], rest];
        }
        return entry;
    });
}

describe('language-server session golden replay', () => {
    for (const recorded of golden.sessions) {
        it(recorded.name, async () => {
            const actual = await scenarios.runSessionScenario(recorded.scenario, {
                LanguageServerSession,
                RequestError: LanguageServerRequestError,
                setConnectionFactory: (factory: (options: unknown) => unknown) => {
                    connection.factory = factory;
                },
            });
            expect(actual.states).toEqual(recorded.states);
            expect(actual.log).toEqual(recorded.log);
        });
    }
});

describe('language-server manager golden replay', () => {
    for (const recorded of golden.manager) {
        it(recorded.name, async () => {
            const actual = await scenarios.runManagerScenario(recorded.scenario, {
                LanguageServerManager,
                writeLanguageServerConfig,
            });
            expect(withoutEnv(actual.log)).toEqual(withoutEnv(recorded.log));
        }, 30_000);
    }
});
