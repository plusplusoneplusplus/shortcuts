// YAML texts for js-yaml's loader: hand-written ones for each rule, and
// seeded mutations of them for the paths between the rules.
'use strict';

const HAND_WRITTEN = [
    '', ' ', '\n', '\n\n', '# only a comment', '\uFEFF', '\uFEFFa: 1', '---', '---\n...', '...', '--- a', '--- a\n--- b', 'a\n...\nb',
    'a\n...\n', '---\na: 1\n---\n', '--- |\n text\n', '--- # c\na: 1', 'a\0b', '  a: 1\n  b: 2', '\ta: 1', 'a:\n\tb: 1', 'a:\n  \tb: 1', '- a\n\t- b',
    // Scalars and their types.
    '~', 'null', 'Null', 'NULL', 'nULL', 'true', 'True', 'TRUE', 'tRUE', 'false', 'yes', 'on', 'no', '0', '-0', '+0', '-00', '00', '01', '08', '0o17', '0o18',
    '0O17', '0x1F', '0xg', '0x', '0b101', '0b2', '0b', '-0x10', '+0b11', '1_000', '123456789012345678901234567890', `0x${'f'.repeat(20)}`,
    '0x20000000000001', '0x20000000000003', '0x40000000000002000000000001', `0x${'f'.repeat(300)}`, '9'.repeat(400), '1.', '1.5', '.5', '-.5', '+1.5', '1e3', '1.e3', '1e999',
    '1.5E-3', '.5e1', '.', '-', '+', '-1', '+1', '.inf', '-.inf', '+.Inf', '.INF', '.nan', '.NaN', '.NAN', '-.nan', '1e', '1e+', '12:30:45', '190:20:30',
    '2026-01-01', '2026-1-1', '2026-13-40', '2026-02-30', '0050-01-01', '0100-03-01', '9999-12-31', '2026-01-01T10:20:30Z', '2026-01-01t1:20:30.5+05:30',
    '2026-01-01 10:20:30.123456 -8', '2026-01-01 10:20:30', '2026-1-1 1:02:03', '2026-01-01 10:20', '2026-01-01T10:20:30.', '2026-00-00T99:99:99Z',
    '2026-01-01 10:20:30 Z', '2026-01-01 10:20:30 +5:3', '<<', "'<<'", 'plain text', 'a b\n c\n\n d', 'a # c', 'a#b', 'a: b: c', 'a:b', ':a', '-a', '?a', '- ', '?', ':',
    '@a', '`a', '%a', '%a\nb', '&', '*', '!', '|', '>', "'", '"', ',', '[', ']', '{', '}', '#', 'http://a.b/c?d=e#f', 'a\u0001b', 'a\u0085b', 'a\u2028b', 'a\uFFFEb', '😀', 'k: 😀 x\n😀: 1',
    // Quoted scalars.
    "''", '""', "'it''s'", "'a\n b\n\n  c '", '"a\n b\n\n  c "', '"a \\\n   b"', '"\\0\\a\\b\\t\\n\\v\\f\\r\\e\\ \\"\\/\\\\\\N\\_\\L\\P\\\t"',
    '"\\x41\\u0042\\U00000043\\U0001F600"', '"\\uD83D\\uDE00"', '"\\uD83D"', '"\\UFFFFFFFF"', '"\\U00110000"', '"\\x4"', '"\\xZZ"', '"\\q"', '"abc', "'abc", '"a\n--- b"',
    "'a\n... b'", '"a\n---\nb"', "'a\n...\nb'", '"tab\there"', '"\u0001"', "'\u0007'", '"a" b', "'a' 'b'", '"a": 1', "'a' : 1", '"a":1', '"1"', "'true'",
    // Block scalars.
    'a: |\n  x\n  y\n', 'a: |-\n  x\n\n', 'a: |+\n  x\n\n\n', 'a: |+\n\n\nb: 1', 'a: >\n  x\n  y\n\n  z\n', 'a: >-\n  x\n    more\n  y\n', 'a: >+\n  x\n\n\n  y\n\n', 'a: |2\n   x\n',
    'a: |1-\n  x', 'a: |-1\n  x', 'a: |0\n x', 'a: |++\n x', 'a: |12\n x', 'a: | # c\n  x', 'a: |x\n  y', 'a: |\nb', '|\n', '|\nx', '>\n\n\n  x\n   y\n  z', 'a: |\n    x\n  y\n',
    'a: |\n\n    x\n   y\n', '- |\n x\n- >\n y', 'a: |\n  x\n # c\nb: 1', 'a: |\n\t x', 'a: |\n  \u0001', 'a: >\n\n  \tx\n  y\n', 'a: |\r\n  x\r\n  y\r\n', 'a: |\r  x\r', 'a: |', 'a: >-',
    // Block collections.
    'a: 1\nb: 2', 'a:\nb:', 'a:\n  b:\n    c: 1\n  d: 2\ne: 3', '- 1\n- 2', '-\n-\n- a', '- - 1\n  - 2\n- 3', '- a: 1\n  b: 2\n- c: 3', 'a:\n- 1\n- 2\nb: 3', 'a:\n - 1\n- 2', 'a:\n  - 1\n - 2',
    '- a\n b', '- a\n  b', 'a: 1\n  b: 2', 'a:\n  b: 1\n c: 2', 'a: 1\nb', 'a: 1\nb\nc: 2', 'a\nb: 1', 'a: - b', 'a: b\n - c', '- a\nb: 1', 'a: 1\n- b', '? a\n: 1', '? a\n? b\n: 2', '? a', '? - x\n  - y\n: 1',
    '? {a: 1}\n: 2', '? [a, [b]]\n: 1', '? [a, {b: c}, ~, 1.5, true]\n: 1', '? |\n  k\n: v', ': a', '? a\nb: 1', 'a: 1\n? b\n: 2\nc: 3', '?\ta\n:\tb', 'a: 1\na: 2', 'a:\n  b: 1\n  b: 2', '{a: 1, a: 2}', '\n\na: 1\n\n\na: 2',
    '1: a\n0: b\nx: c\n01: d', '~: 1', 'null: 1\n~: 2', 'true: 1', '1.0: a', '1e21: a', '-0.0: a', '.nan: a\n.inf: b\n-.inf: c', '__proto__: 1', '__proto__:\n  a: 1\nb: 2', 'constructor: 1\ntoString: 2', 'hasOwnProperty: 1',
    '2026-01-01: a', '9999-12-31: a', '? 2026-01-01T00:00:00Z\n: a', 'a:\r\n  b: 1\r\nc: 2\r\n', 'a: 1\rb: 2\r', 'a:   1   ', 'a :  b', 'a: "x" # c', 'a: "x"y', 'a:\n  "b": 1', 'a: b\n  c', 'a: b\n\n  c\nd: e', 'a:\n\n\n  b', 'a: #c\n  b',
    // Flow collections.
    '[]', '{}', '[a, b]', '[a, b, ]', '[, a]', '[a,, b]', '[a b]', '[a\n, b\n]', '{a: 1, b: 2}', '{a, b: 2}', '{a: , b: }', '{a: 1,}', '{,}', '{a: 1 b: 2}', '[a: 1, b]', '[a: 1, a: 2]', '[? a : b, c]', '{? a : b}', '{? a}', '{?a: b}',
    '["a":1]', '{"a":1}', '{a:1}', '[a:1]', '[a\n: 1]', '{a\n: 1}', '[[1, [2]], {a: {b: []}}]', '{a: 1, a: 2\n  }', '!!str &a\n*a, 1', '[a', '{a: 1', '[a]]', '[a] b', '[a]: 1', '{a: 1}: 2', '[a, b]: 1', '[]: 1', '{}: 1', 'a: [1,\n2]', 'a: [\n1]\nb: 2', '[a, # c\n b]', '[- a]', '[-a, -1]',
    '{[a]: 1}', '{a: [b: c]}', '[a: b: c]', '[\t1,\t2]', 'a: {b: 1}\n  c: 2', "['a', \"b\"]", '[|\n a]', '["a\n b"]', '[a\n b]', '[--- a]', '[\n--- a]', '[a, [b]: c]', '[{a: 1}: 2]', '[*a]', '[&a b, *a]', '[&a b, *a : c]',
    // Anchors, aliases, merges.
    'a: &x 1\nb: *x', 'a: &x {b: 1}\nc: *x', '&a [*a]', '&a {b: *a}', 'a: *x', 'a: &x\nb: *x', '&x a: 1\nb: *x', '&x\na: 1', 'a: &x &y 1', 'a: &x\n  &y b: 1', 'a: & b', 'a: * b', 'a: &x *x', 'a: &x\n  - 1\nb: *x', '- &a 1\n- &a 2\n- *a',
    'a: &x "q"\n*x : 2', '*x', 'a: &x 1\n*x: 2', 'a: &x-y.z 1\nb: *x-y.z', 'a: &x\n\n  b: 1\nc: *x', '- &x\n  a: 1\n- *x', '- &x a: 1\n- *x', '- &x a\n- &x b: *x\n- *x',
    'a: &x {b: 1, c: 2}\nd:\n  <<: *x\n  c: 3', 'd:\n  c: 3\n  <<: {b: 1, c: 2}', 'd:\n  <<: [{a: 1}, {a: 2, b: 3}]', '<<: 1', '<<: [1]', '<<: ~', '<<:', '<<: [[a, b]]', '<<: 2026-01-01', '<<: !!binary QUJD', '"<<": 1', '<<: {a: 1}\n<<: {b: 2}',
    '<<: {a: 1}\na: 2\na: 3', 'a: 1\n<<: {a: 2}\na: 3', '{<<: {a: 1}, b: 2}', '[<<: {a: 1}, <<: {a: 2}]', '&a\nb: 1\n<<: *a', `<<: [${'{},'.repeat(101)}]`, `<<: [${'{a: 1},'.repeat(100)}]`,
    `- &a {${Array.from({ length: 150 }, (_, i) => `k${i}: 1`).join(', ')}}\n${'- <<: *a\n'.repeat(70)}`, '? <<\n: {a: 1}', '!!merge <<: {a: 1}', '!!str <<: {a: 1}', '? !!merge\n: {a: 1}',
    // Tags.
    '!!str 1', '!!str', '!!str ~', '!!int "1"', '!!int a', '!!int', '!!float 1', '!!float 1.5', '!!float a', '!!bool "true"', '!!bool x', '!!null ""', '!!null', '!!null ~', '!!null x', '!!timestamp 2026-01-01', '!!timestamp x', '!!merge <<', '!!merge x', '!!merge',
    '!!seq [a]', '!!seq', '!!seq {a: 1}', '!!seq a', '!!map {a: 1}', '!!map', '!!map [a]', '!!map\na: 1', '!!map\n  !!str a: 1', '!!seq\n- a', 'a: !!seq\n- 1', 'a: !!map\n  b: 1', '!!set {a, b}', '!!set {a: 1}', '!!set', '!!set\n? a\n? b',
    '!!omap [a: 1, b: 2]', '!!omap [a: 1, a: 2]', '!!omap [a]', '!!omap [{a: 1, b: 2}]', '!!omap [{}]', '!!omap', '!!omap [2026-01-01]', '!!pairs [a: 1, a: 2]', '!!pairs [a]', '!!pairs', '!!pairs [{}]', '&p !!pairs [a: &q {b: 1}, c: *q]',
    '!!binary QUJD', '!!binary QUI=', '!!binary QQ==', '!!binary ""', '!!binary', '!!binary Q', '!!binary "QU JD"', '!!binary |\n  QUJD\n  QUJD\n', '!!binary QUJDRA==', '!!binary é', '!!binary "="',
    '!foo a', '!foo', '! a', '! 1', '! [a]', '!', '!<tag:yaml.org,2002:str> 1', '!<tag:yaml.org,2002:int> 1', '!<!foo> 1', '!<', '!<>', '!<> a>', '!<?> "1"', '!<?> [1]', '!<?> 1', '!<a b> 1', '!<a', '!!foo 1', '!e!foo 1', '!e!f!g 1', '!a[b 1', '!a,b 1', '!a%41 1', '!a%4 1', '!a%ff 1',
    '!é 1', '!aé 1', '!!str !!int 1', '!!str &a 1', '&a !!str 1', '!!str *a', '!a_b! c', '!<%> 1', '- !!str\n- !!int 3', '!!str\n--- a', '!!str # c\n1', '{a: !!str 1, b: !!str }', '[!!str , a]', '[!!str]', '!!str,', '!!constructor 1', '!!js/undefined 1', '!!toString 1',
    // Directives.
    '%YAML 1.2\n---\na', '%YAML 1.1\n--- a', '%YAML 1.3\n--- a', '%YAML 2.0\n--- a', '%YAML 01.2\n--- a', '%YAML 1\n--- a', '%YAML\n--- a', '%YAML 1.2 x\n--- a', '%YAML 1.2\n%YAML 1.2\n--- a', '%YAML 1.2\na', '%YAML 1.2 # c\n--- a', '%YAML 1.2', '%', '% a\n--- b', '%FOO bar\n--- a', '%constructor a\n--- a',
    '%TAG ! tag:yaml.org,2002:\n--- !str 1', '%TAG !! tag:example,\n--- !!str 1', '%TAG !e! tag:yaml.org,2002:\n--- !e!str 1', '%TAG !e! x\n%TAG !e! y\n--- a', '%TAG !e!\n--- a', '%TAG e x\n--- a', '%TAG !e! [x\n--- a', '%TAG !e! %ff\n--- a', '%TAG !e! !m\n--- !e!x 1', '%TAG !e! tag:yaml.org,2002:s%74\n--- !e!r 1',
    // Limits and long lines.
    `${'['.repeat(99)}${']'.repeat(99)}`, `${'['.repeat(120)}${']'.repeat(120)}`, `${'- '.repeat(120)}a`, `${'x'.repeat(200)}: ]${'y'.repeat(200)}`, `a: 1\nb: 2\nc: 3\nd: 4\ne: "\\q"\nf: 5\ng: 6\nh: 7`, `${'a: 1\n'.repeat(1)}${Array.from({ length: 12 }, (_, i) => `k${i}: 1`).join('\n')}\nk3: 2\nz: 1`,
    `a:\n  - "${'long '.repeat(40)}\\q ${'tail '.repeat(40)}"\nb: 1`, 'a:\tb\n\tc: ]\n',
    // The files coc reads.
    'id: daily\nname: "Daily: report"\ncron: 0 9 * * 1-5\ntarget: |-\n  Summarise yesterday.\n\n  - PRs\n  - issues\nparams:\n  repo: owner/name\n  count: 3\nonFailure: notify\nstatus: active\ncreatedAt: 2026-01-02T03:04:05.678Z\nevents:\n  - event: pull_request\n    types: [opened, labeled]\n    labels: ["needs review"]\n',
    'name: Nightly\non:\n  schedule:\n    - cron: "0 2 * * *"\n  pull_request:\n    types: [opened]\n  issues:\ntarget: >-\n  Run the nightly\n  checks.\n',
    '# CoC\nmodel: claude\nparallel: 5\nserve:\n  port: 4000\n  host: localhost\n  theme: auto\nlogging:\n  level: info\n  stores: {ai: debug, queue: info}\nfeatures: &f\n  a: true\nmore:\n  <<: *f\n  b: false\n',
    'github.com:\n    users:\n        octo:\n            oauth_token: x\n        other:\n    git_protocol: https\n    user: octo\n', 'description: Login\nitems:\n  - name: auth.ts\n    path: src/auth.ts\n    type: source\n  - name: "Fix: login"\n    type: commit\n    hash: 0123456\n', 'status: in-progress\n', 'title: a: b\nstatus: done',
];

/** mulberry32. */
function random(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const PIECES = [
    ' ', '  ', '\n', '\n  ', '\n- ', '\n\n', '\t', '\r\n', ':', ': ', '- ', '? ', ',', '[', ']', '{', '}', '#', ' #', '&a ', '*a', '*a ', '!!str ', '!!map ', '!!seq ', '!!int ', '!x ', '! ', '|', '>', '|-\n  ', '>+\n  ',
    "'", '"', '\\', '\\n', '%', '---', '\n---\n', '...', '<<: ', '<<', 'a', 'b: 1', '1', '~', 'null', 'true', '2026-01-01', '.5', '0x1f', '\u0001', 'é', '&a\n', '&b !!str ', '\n  &a ', '\n ', '? a\n: ', '{a: 1}',
];

/** `count` mutated texts, the same for the same seed. */
function mutations(count, seed) {
    const next = random(seed);
    const pick = list => list[Math.floor(next() * list.length)];
    const small = HAND_WRITTEN.filter(text => text.length < 400);
    return Array.from({ length: count }, () => {
        let text = pick(small);
        if (next() < 0.35) text += pick(['\n', '', ' ', ', ']) + pick(small);
        for (let edits = Math.floor(next() * 4); edits >= 0; edits--) {
            const at = Math.floor(next() * (text.length + 1));
            const kind = next();
            if (kind < 0.5) text = text.slice(0, at) + pick(PIECES) + text.slice(at);
            else if (kind < 0.75) text = text.slice(0, at) + text.slice(at + 1 + Math.floor(next() * 3));
            else if (kind < 0.9) text = text.slice(0, at) + pick(PIECES) + text.slice(at + 1);
            else text = text.replace(/\n/g, '\n  ');
        }
        return text;
    });
}

/**
 * A loaded value as one line of text that keeps what JSON loses: number
 * spellings, dates, bytes, key order, and which collections are the same one.
 */
function describe(value) {
    const seen = new Map();
    const walk = item => {
        if (item === undefined) return 'undefined';
        if (item === null) return 'null';
        if (typeof item === 'boolean') return String(item);
        if (typeof item === 'number') return Object.is(item, -0) ? '#-0' : `#${item}`;
        if (typeof item === 'string') return JSON.stringify(item);
        if (item instanceof Date) return `date(${item.getTime()})`;
        if (item instanceof Uint8Array) return `bytes(${[...item].join(',')})`;
        if (seen.has(item)) return `*${seen.get(item)}`;
        seen.set(item, seen.size);
        const name = `&${seen.get(item)}`;
        if (Array.isArray(item)) return `${name}[${item.map(walk).join(',')}]`;
        return `${name}{${Object.keys(item).map(key => `${JSON.stringify(key)}:${walk(item[key])}`).join(',')}}`;
    };
    return walk(value);
}

/** What `load` does with a text: `= value` or `! error text`. */
function outcome(load, text) {
    let value;
    try {
        value = load(text);
    } catch (error) {
        return `! ${error.message}`;
    }
    return `= ${describe(value)}`;
}

module.exports = { HAND_WRITTEN, mutations, outcome };
