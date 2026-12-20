/**
 * N-API boundary tests for the connectors' text logic.
 *
 * `rust/core/tests/connector.rs` pins the Rust to the TypeScript it replaced;
 * this replays the same golden through the addon and the wrapper, which
 * rebuild the command union (key presence included), apply the caller's help
 * formatters to the native segments, and keep the `RangeError` and `null`
 * answers of the old functions.
 */

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    chunkWhatsAppText,
    formatMessagingHelp,
    formatMessagingHelpCommands,
    hasRasterImageSignature,
    validateWhatsAppMedia,
    whatsAppBotStatus,
    formatWhatsAppOutbound,
    formatWhatsAppQuestion,
    isMessagingControlCommand,
    loadNativeConnector,
    messagingCommandSpecs,
    messagingModeSpecs,
    nativeConnectorStatus,
    parseMessagingCommand,
    stripWhatsAppGlobalPrefix,
    type MessagingHelpFormat,
    type MessagingPlatform,
} from '../src/connector';

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/connector/golden.json'), 'utf8'));

const FORMATTERS = {
    strong: (t: string) => `<b>${t}</b>`,
    code: (t: string) => `<c>${t}</c>`,
    escape: (t: string) => t.replace(/[<>*_`\\|]/g, '\\$&'),
};
const formatOf = (names: Array<keyof typeof FORMATTERS>): MessagingHelpFormat =>
    Object.fromEntries(names.map(name => [name, FORMATTERS[name]]));

describe('connector capability', () => {
    it('reports the capability as loaded', () => {
        expect(nativeConnectorStatus().loaded).toBe(true);
    });

    it('parses every golden message with the same keys and values', () => {
        expect(golden.parse.length).toBeGreaterThan(2000);
        for (const c of golden.parse) {
            const options = c.fixedTeamsChannel === null ? undefined : { fixedTeamsChannel: c.fixedTeamsChannel };
            const actual = parseMessagingCommand(c.input, c.platform ?? undefined, options);
            const expected = Object.fromEntries(c.keys.map((key: string) => [key, c.expected[key]]));
            expect(actual, JSON.stringify(c.input)).toStrictEqual(expected);
            expect(isMessagingControlCommand(actual)).toBe(c.control);
        }
    });

    it('lists the spec tables', () => {
        expect(messagingCommandSpecs()).toStrictEqual(golden.commandSpecs);
        expect(messagingModeSpecs()).toStrictEqual(golden.modeSpecs);
    });

    it('applies the caller formatters to the help', () => {
        expect(formatMessagingHelp()).toBe(golden.helpText);
        for (const c of golden.help) {
            const format = {
                ...formatOf(c.formatters), platform: (c.platform ?? undefined) as MessagingPlatform | undefined,
                fixedTeamsChannel: c.fixedTeamsChannel ?? undefined,
            };
            expect(formatMessagingHelp(format)).toBe(c.expected);
        }
        for (const c of golden.helpCommands) {
            expect(formatMessagingHelpCommands(c.specs, formatOf(c.formatters))).toBe(c.expected);
        }
    });

    it('calls each formatter once per styled run, in output order', () => {
        const calls: string[] = [];
        formatMessagingHelpCommands(
            [{ group: 'G', usage: 'u', summary: 's', example: 'e' }],
            { strong: t => (calls.push(`strong:${t}`), t), escape: t => (calls.push(`escape:${t}`), t) },
        );
        expect(calls).toEqual(['strong:G', 'escape:u', 'escape:s', 'escape:e']);
    });

    it('formats WhatsApp turns and questions', () => {
        for (const c of golden.outbound) expect(formatWhatsAppOutbound(c.opts)).toBe(c.expected);
        for (const c of golden.question) expect(formatWhatsAppQuestion(c.opts)).toBe(c.expected);
        for (const c of golden.strip) expect(stripWhatsAppGlobalPrefix(c.text)).toBe(c.expected);
    });

    it('chunks by UTF-16 code units', () => {
        for (const c of golden.chunk) {
            for (const r of c.results) {
                const chunks = chunkWhatsAppText(c.text, r.limit ?? undefined);
                expect(chunks.join('')).toBe(c.text);
                expect(chunks.map(chunk => chunk.length)).toEqual(r.lengths);
            }
        }
    });

    it('keeps the old argument errors', () => {
        expect(() => chunkWhatsAppText('abc', 1)).toThrow(RangeError);
        expect(() => chunkWhatsAppText('abc', 2.5)).toThrow(RangeError);
        expect(() => chunkWhatsAppText('abc', Number.NaN)).toThrow(RangeError);
        expect(chunkWhatsAppText('abc', Number.MAX_SAFE_INTEGER)).toEqual(['abc']);
        expect(() => loadNativeConnector().chunkWhatsAppText('abc', 1)).toThrow('Invalid WhatsApp chunk size');
        expect(loadNativeConnector().stripWhatsAppGlobalPrefix('x')).toBeNull();
    });
});

describe('WhatsApp media rules', () => {
    it('validates outbound media and image signatures through the addon', () => {
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        expect(hasRasterImageSignature('image/png', png)).toBe(true);
        expect(validateWhatsAppMedia(png, 'a.png', 'IMAGE/PNG')).toBeNull();
        expect(validateWhatsAppMedia(Buffer.from('x'), 'a.png', 'image/png')).toBe('invalid');
        expect(validateWhatsAppMedia(Buffer.alloc(10 * 1024 * 1024 + 1), 'a.bin', 'application/pdf')).toBe('size-limit');
        expect(whatsAppBotStatus('pairing')).toBe('qr-pending');
    });
});
