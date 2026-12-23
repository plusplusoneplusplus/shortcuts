/**
 * N-API boundary tests for the server browser and for messages between
 * servers. `rust/core/tests/server_browser.rs` replays the same golden against
 * the Rust core; coc's own tests cover the browser search on real folders.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { dialablePeers, routeThreadMessage } from '../src/peer-channel';
import { browserInputCall, chromiumExitMessage, findChromium, isServerBrowserPageAllowed, serverBrowserPageRefusal, sharedSignIn } from '../src/server-browser';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: { inputs: any[]; pages: any[]; signIns: any[]; peers: any[]; messages: any[] } =
    JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'server_browser', 'golden.json'), 'utf8'));

describe('server browser', () => {
    it('plays viewer inputs as before', () => {
        for (const { input, size, platform, call } of golden.inputs) expect(browserInputCall(input, size, platform)).toEqual(call);
    });

    it('allows the same pages', () => {
        for (const { url, sites, allowed, refusal } of golden.pages) {
            expect(isServerBrowserPageAllowed(url, sites), url).toBe(allowed);
            expect(serverBrowserPageRefusal(url, sites)).toBe(refusal);
        }
    });

    it('shares the same sign-ins', () => {
        for (const { url, cookies, signIn, error } of golden.signIns) {
            if (error) expect(() => sharedSignIn(url, cookies)).toThrow(error);
            else expect(sharedSignIn(url, cookies)).toEqual(signIn);
        }
    });

    it('explains an exit and a missing browser', () => {
        expect(chromiumExitMessage({ executable: 'x', sandboxBlocked: false, stderr: 'why', code: null, signal: 'SIGABRT' })).toBe('Chromium stopped (SIGABRT): why');
        expect(() => findChromium('linux', {}, '/nowhere')).toThrow('No Chrome or Chromium found on this server');
    });
});

describe('messages between servers', () => {
    it('dials the same peers', () => {
        for (const { servers, self, peers } of golden.peers) expect(dialablePeers(servers, self)).toEqual(peers);
    });

    it('routes thread messages as before', () => {
        for (const { payload, stored, answer } of golden.messages) {
            const thread = payload?.project && payload.sandboxId ? stored.thread : undefined;
            const route = routeThreadMessage({ ...stored, thread, payload, from: 'arm' });
            if (answer.status === 'refused') expect(route).toEqual({ refused: answer.reason });
            else expect(route).toMatchObject({ [answer.status === 'delivered' ? 'post' : 'forward']: answer.chatId });
        }
    });
});
