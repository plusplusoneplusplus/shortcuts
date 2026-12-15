/**
 * Contract with the installed Claude Agent SDK: Stop finds the `claude` CLI's
 * process tree through the PID the SDK reports to `onProcessSpawned`. If an
 * SDK upgrade drops that callback, Stop would silently leave background
 * shells running, so fail here instead.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('Claude Agent SDK spawn contract', () => {
    it('reports the spawned CLI PID through options.onProcessSpawned', () => {
        // The package exports no package.json; find it on the module path.
        let dir = __dirname;
        let source: string | undefined;
        while (!source) {
            const candidate = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
            if (fs.existsSync(candidate)) source = fs.readFileSync(candidate, 'utf8');
            else if (path.dirname(dir) === dir) throw new Error('claude-agent-sdk is not installed');
            else dir = path.dirname(dir);
        }
        expect(source).toMatch(/this\.options\.onProcessSpawned\([\w$]+\.pid/);
    });
});
