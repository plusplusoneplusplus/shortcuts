/**
 * The relays behave step by step like the TypeScript state machines Rust
 * replaced. `tests/live_relays.rs` replays the same scripts without Node.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { BrowserControlRelay } from '../../../src/server/streaming/browser-control-relay';
import { DashboardDiscoveryRelay } from '../../../src/server/streaming/dashboard-discovery-relay';

interface Script { relay: 'browser' | 'dashboard'; steps: unknown[]; happened: Record<string, unknown> }

const require = createRequire(import.meta.url);
const fixtures = '../../../../coc-native/rust/core/tests/fixtures/live_relays';
const { drive } = require(`${fixtures}/drive.cjs`) as { drive(relay: unknown, script: Script): Promise<Array<{ sent: unknown[]; ended: unknown[] }>> };
const golden = require(`${fixtures}/golden.json`) as Script[];

describe('live relays', () => {
    it.each(['browser', 'dashboard'] as const)('%s relay matches every recorded script', async kind => {
        const scripts = golden.filter(script => script.relay === kind);
        expect(scripts.length).toBeGreaterThan(300);
        for (const [index, script] of scripts.entries()) {
            const log = await drive(kind === 'browser' ? BrowserControlRelay : DashboardDiscoveryRelay, script);
            const happened = Object.fromEntries(log.flatMap((step, at) => step.sent.length || step.ended.length ? [[at, step]] : []));
            expect(happened, `${kind} script ${index}`).toEqual(script.happened);
        }
    });
});
