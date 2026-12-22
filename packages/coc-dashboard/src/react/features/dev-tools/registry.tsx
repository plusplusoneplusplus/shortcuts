/**
 * The Dev Tools registry — the ordered list of cards the panel renders.
 *
 * The first entry is expanded by default when the dialog opens. Everything here
 * is client-side only: no fetch, no server routes.
 */

import type { DevTool } from './types';
import { ProgrammerCalculatorCard } from './ProgrammerCalculatorCard';
import { BitFlagDecoderCard } from './BitFlagDecoderCard';
import { BaseConverterCard } from './BaseConverterCard';
import { EncodersCard } from './EncodersCard';
import { TimestampCard } from './TimestampCard';
import { ByteSizeCard } from './ByteSizeCard';
import { TokenGeneratorCard } from './TokenGeneratorCard';
import { RegexTesterCard } from './RegexTesterCard';
import { JsonFormatterCard } from './JsonFormatterCard';
import { CronCard } from './CronCard';
import { HashCard } from './HashCard';
import { JwtDecoderCard } from './JwtDecoderCard';
import { tr } from '../../../i18n';

export const DEV_TOOLS: readonly DevTool[] = [
    {
        id: 'calculator',
        name: tr('devTools.programmerCalculator'),
        description: tr('devTools.evaluateCStyleIntegerExpressionsWith'),
        keywords: ['calc', 'calculator', 'hex', 'binary', 'octal', 'bitwise', 'shift', 'bits'],
        component: ProgrammerCalculatorCard,
    },
    {
        id: 'bit-flags',
        name: tr('devTools.bitFlagDecoder'),
        description: tr('devTools.decodeANumberAgainstPastedC'),
        keywords: ['flag', 'flags', 'bitflag', 'bitmask', 'mask', 'enum', 'decode', 'bits', 'cpp'],
        component: BitFlagDecoderCard,
    },
    {
        id: 'base-converter',
        name: tr('devTools.baseConverter'),
        description: tr('devTools.convertAnIntegerBetweenAnyTwo'),
        keywords: ['base', 'radix', 'hex', 'binary', 'octal', 'base36', 'convert'],
        component: BaseConverterCard,
    },
    {
        id: 'encoders',
        name: tr('devTools.encodersDecoders'),
        description: tr('devTools.base64UrlComponentAndHtmlEntity'),
        keywords: ['base64', 'b64', 'url', 'uri', 'percent', 'html', 'entity', 'escape', 'encode', 'decode'],
        component: EncodersCard,
    },
    {
        id: 'timestamp',
        name: tr('devTools.timestampConverter'),
        description: tr('devTools.epochSecondsOrMillisecondsIso8601'),
        keywords: ['time', 'timestamp', 'epoch', 'unix', 'iso', 'date', 'clock'],
        component: TimestampCard,
    },
    {
        id: 'byte-size',
        name: tr('devTools.byteSizeConverter'),
        description: tr('devTools.bytesInDecimalKbMbGb'),
        keywords: ['byte', 'size', 'kb', 'mb', 'gb', 'kib', 'mib', 'gib', 'storage'],
        component: ByteSizeCard,
    },
    {
        id: 'tokens',
        name: tr('devTools.uuidTokenGenerator'),
        description: tr('devTools.uuidV4PlusRandomHexAnd'),
        keywords: ['uuid', 'guid', 'token', 'random', 'secret', 'key', 'nonce', 'id'],
        component: TokenGeneratorCard,
    },
    {
        id: 'regex',
        name: tr('devTools.regexTester'),
        description: tr('devTools.testAPatternAgainstAString'),
        keywords: ['regex', 'regexp', 'pattern', 'match', 'capture', 'group', 'search'],
        component: RegexTesterCard,
    },
    {
        id: 'json',
        name: tr('devTools.jsonFormatter'),
        description: tr('devTools.prettyPrintMinifyAndValidateJson'),
        keywords: ['json', 'format', 'pretty', 'minify', 'validate', 'indent', 'parse'],
        component: JsonFormatterCard,
    },
    {
        id: 'cron',
        name: tr('devTools.cronExplainer'),
        description: tr('devTools.readA5FieldCronExpression'),
        keywords: ['cron', 'crontab', 'schedule', 'time', 'job', 'timer', 'next run'],
        component: CronCard,
    },
    {
        id: 'hash',
        name: tr('devTools.hashGenerator'),
        description: tr('devTools.sha1Sha256AndSha'),
        keywords: ['hash', 'digest', 'sha', 'sha1', 'sha256', 'sha512', 'checksum', 'crypto'],
        component: HashCard,
    },
    {
        id: 'jwt',
        name: tr('devTools.jwtDecoder'),
        description: tr('devTools.decodeAJwtHeaderAndPayload'),
        keywords: ['jwt', 'token', 'bearer', 'claims', 'auth', 'base64url', 'exp'],
        component: JwtDecoderCard,
    },
];

/** The tool expanded when the dialog first mounts. */
export const DEFAULT_EXPANDED_TOOL_ID = DEV_TOOLS[0]?.id ?? '';
