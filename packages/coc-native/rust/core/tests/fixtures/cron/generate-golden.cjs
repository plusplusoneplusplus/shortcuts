// Generates golden.json from the TypeScript cron code the server used before
// the Rust port. packages/coc-client keeps that code for the browser, so:
//   node generate-golden.cjs golden.json [path/to/cron-utils.ts]
// (Node >= 22.18 loads the .ts directly.) Each time zone runs in a child
// process with TZ set, so `Date` does its local-time arithmetic in that zone.
// Rust's tests/cron.rs replays every case against the native implementation.
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const SOURCE = path.resolve(process.argv[3] ?? path.join(__dirname, '../../../../../../coc-shared/src/coc/cron-utils.ts'));

// parseCron/nextCronTime never finish on a zero step over a non-empty range;
// those expressions are pinned by Rust unit tests instead.
const EXPRESSIONS = [
    '* * * * *', '0 9 * * *', '*/15 * * * *', '*/7 */5 * * *', '30 2 * * *', '30 1 * * *', '0 2 * * *',
    '0 3 * * *', '0 0 * * *', '15 0 * * *', '0 2 * * 0', '0 0 29 2 *', '0 0 31 * *', '0 0 30 2 *',
    '0 */6 * * 1-5', '5,35 0-23/3 1,15 * *', '0 0 1 1 *', '59 23 31 12 *', '0 12 * * 7', '1-5/2 * * * *',
    '5/10 * * * *', '-0 * * * *', '+5 * * * *', '1e1 * * * *', '0x10 * * * *', '* 25 * * *', '0 0 * 13 *', '00 09 * * *', ',,5 * * * *', '1,2,3 4 5 6 *',
    '0 0 13 * 5', '45 23 * * 6', '0 1-3 * 3,10,11 0', '0 9 1-7 * 1', '30 */2 * * *',
    '*/1 */1 */1 */1 */1', '1/2/3 * * * *', '0 0 1 */3 *', '0 12 15 6 *',
];

// Minutes that never match walk all 366 days minute by minute: one instant in a
// few zones keeps the replay fast.
const NEVER_MINUTE = ['abc * * * *', '60 * * * *', '5-1 * * * *', '-1 * * * *'];
const NEVER_MINUTE_ZONES = ['UTC', 'America/New_York', 'Australia/Lord_Howe'];

const VALIDATE = [
    '', '   ', '* * * *', '* * * * * *', 'too many * * * * * *', ' * * * * *　', '* *\t*\n*\r\n*',
    '*\u0085* * * *', '﻿* * * * *', '* * * *﻿*', '0 9 * * *', 'a b c d e', '5/0 * * * *', '5-1/0 * * * *',
    ',,,, * * * *', '*/ * * * *', '/5 * * * *',
];

const DESCRIBE = [
    '* * * * *', '*/5 * * * *', '*/05 * * * *', '*/5 1 * * *', '0 */2 * * *', '00 */2 * * *', '0 9 * * *',
    '5 9 * * 1,3,5', '5 9 * * 0,7,-0,+2,1abc,x,00,1.5,', '0 9,17 * * *', '0 17,9,9 * * 1',
    '0 007,99999999999999999999999,1 * * *', '0 9 * * 1-5', '  0 9 * * *  ', 'bad', '', '0 9 1 * *',
    '0 9 * 1 *', `0 ${'9'.repeat(400)},1 * * *`, '0 9,x * * *', '0 9, * * *', '1 2 3 4', '7 7 * * *',
    '123 4567 * * *', ' 0 9 * * *　', '0 */0 * * *', '*/x * * * *', '0 9 * * 8,9', '* 9 * * *',
    '0 9,17 * * 2', '0 1,2 * * *', '0 1,2 1 * *', '0 1,2 * * * *', '5 9 * * 9007199254740993',
];

const ZONES = [
    'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Australia/Sydney',
    'Australia/Lord_Howe', 'Asia/Kolkata', 'Asia/Kathmandu', 'Asia/Tokyo', 'America/St_Johns', 'Pacific/Chatham',
    'America/Santiago', 'America/Havana', 'Asia/Beirut', 'America/Sao_Paulo', 'Pacific/Apia', 'Asia/Shanghai',
];

const MIN = 60_000;
const HOUR = 60 * MIN;

/** UTC instants in [from, to) where the local offset changes, to the minute. */
function transitions(from, to) {
    const found = [];
    const offset = t => new Date(t).getTimezoneOffset();
    for (let t = from; t < to; t += HOUR) {
        if (offset(t) === offset(t + HOUR)) continue;
        let lo = t;
        let hi = t + HOUR;
        while (hi - lo > MIN) {
            const mid = lo + Math.floor((hi - lo) / 2 / MIN) * MIN;
            if (offset(mid) === offset(lo)) lo = mid; else hi = mid;
        }
        found.push(hi);
    }
    return found;
}

function child() {
    const { nextCronTime } = require(SOURCE);
    const plain = [
        Date.UTC(2025, 0, 1), Date.UTC(2024, 1, 28, 23, 59, 59, 999), Date.UTC(2024, 11, 31, 23, 59, 30, 500),
        Date.UTC(1969, 11, 31, 23, 0, 0), Date.UTC(2100, 1, 27, 12, 0, 0), Date.UTC(2026, 6, 15, 8, 30, 17, 250),
        Date.UTC(2011, 11, 29, 9, 59, 0),
    ];
    const near = transitions(Date.UTC(2024, 0, 1), Date.UTC(2027, 0, 1))
        .flatMap(t => [-90 * MIN, -61 * MIN, -30 * MIN - 1234, -MIN, 0, MIN, 29 * MIN + 59_999, 61 * MIN, 150 * MIN].map(d => t + d));
    const run = (after, expressions) => ({
        after,
        cases: expressions.map(expr => [expr, after.map(t => {
            const next = nextCronTime(expr, new Date(t));
            return next === null ? null : next.getTime();
        })]),
    });
    process.stdout.write(JSON.stringify({
        resolved: Intl.DateTimeFormat().resolvedOptions().timeZone,
        groups: [
            run([...plain, ...near], EXPRESSIONS),
            ...(NEVER_MINUTE_ZONES.includes(process.env.TZ) ? [run(plain.slice(0, 1), NEVER_MINUTE)] : []),
        ],
    }));
}

function main() {
    const { parseCron, describeCron } = require(SOURCE);
    const validate = VALIDATE.map(expr => {
        try {
            parseCron(expr);
            return { expr, error: null };
        } catch (error) {
            return { expr, error: error.message };
        }
    });
    const describe = DESCRIBE.map(expr => ({ expr, text: describeCron(expr) }));
    const next = ZONES.map(timeZone => {
        const out = execFileSync(process.execPath, [__filename, '--child', SOURCE], {
            env: { ...process.env, TZ: timeZone },
            maxBuffer: 256 * 1024 * 1024,
        });
        const { resolved, groups } = JSON.parse(out.toString());
        // ICU may report a legacy alias (Asia/Calcutta); that name is what the
        // server hands the native code, so the fixture keys on it.
        return { timeZone: resolved, groups };
    });
    const golden = { node: process.versions.node, tz: process.versions.tz, validate, describe, next };
    fs.writeFileSync(process.argv[2], JSON.stringify(golden) + '\n');
}

if (process.argv[2] === '--child') child(); else main();
