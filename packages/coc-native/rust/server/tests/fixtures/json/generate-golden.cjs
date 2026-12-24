// Generates golden.json: what connect-es (protobuf-es) writes and reads as JSON
// for the coc.v1 messages in packages/coc-api/src/gen.
//   node generate-golden.cjs [golden.json]
// `write`: [message, wire bytes as hex, JSON text], a full and a sparse sample
// of every message. `read`: [message, JSON text, wire bytes as hex or null when
// protobuf-es refuses the body, and why].
'use strict';

const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const apiRoot = path.resolve(__dirname, '../../../../../../coc-api');
const outFile = process.argv[2] || path.join(__dirname, 'golden.json');
const files = fs.readdirSync(path.join(apiRoot, 'src/gen/coc/v1')).filter(name => name.endsWith('_pb.ts')).sort();

const bundled = buildSync({
    stdin: {
        contents: `
            export { create, createRegistry, fromJson, fromJsonString, toBinary, toJson, ScalarType } from '@bufbuild/protobuf';
            export { reflect } from '@bufbuild/protobuf/reflect';
            ${files.map((name, i) => `import * as f${i} from './src/gen/coc/v1/${name.slice(0, -3)}';`).join('\n')}
            export const modules = [${files.map((_, i) => `f${i}`).join(', ')}];
        `,
        resolveDir: apiRoot,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    nodePaths: [path.resolve(apiRoot, '../../node_modules')],
}).outputFiles[0].text;
const m = { exports: {} };
new Function('module', 'exports', 'require', bundled)(m, m.exports, require);
const { create, fromJson, fromJsonString, toBinary, toJson, ScalarType, reflect, modules } = m.exports;

const messages = modules.flatMap(mod => Object.values(mod))
    .filter(value => value && value.kind === 'message' && value.typeName.startsWith('coc.v1.') && !value.parent)
    .sort((a, b) => (a.typeName < b.typeName ? -1 : 1));

let seed = 7;
const next = n => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor(seed / 65536) % n;
};
const pick = list => list[next(list.length)];
const STRINGS = ['a', '', 'two words', 'quote " \\ / slash', 'tab\tline\nend\r\u0001\u007f', 'é ☃ 😀 \u2028', '<b>&amp;</b>'];
const DOUBLES = [0.5, 1, 0, 1e21, 1e-7, 123456789.25, 100000000000, NaN, Infinity, -Infinity];

function scalar(type) {
    switch (type) {
        case ScalarType.STRING: return pick(STRINGS);
        case ScalarType.BOOL: return next(3) > 0;
        case ScalarType.BYTES: return new Uint8Array([0, 1, 254, 255].slice(0, 1 + next(4)));
        case ScalarType.DOUBLE: return pick(DOUBLES);
        case ScalarType.INT32: return pick([1, -1, 0, 2147483647, -2147483648]);
        case ScalarType.UINT32: return pick([1, 0, 4294967295]);
        case ScalarType.INT64: return pick([1n, -1n, 0n, 9007199254740993n, -9223372036854775808n]);
        case ScalarType.UINT64: return pick([1n, 0n, 18446744073709551615n]);
        default: throw new Error(`no sample for scalar ${type}`);
    }
}
const JSON_VALUES = [null, true, 1.5, 'text', { a: 1, b: { c: [] } }, [1, 'x', null], {}, []];

function sample(desc, depth, sparse) {
    const message = create(desc);
    const r = reflect(desc, message);
    if (desc.typeName === 'google.protobuf.Timestamp') {
        const [seconds, nanos] = pick([[1700000000n, 0], [1700000000n, 123000000], [0n, 1000], [-1n, 999999999]]);
        return Object.assign(message, { seconds, nanos });
    }
    if (desc.typeName === 'google.protobuf.FieldMask') {return Object.assign(message, { paths: ['name', 'root_path', 'a.b_c'] });}
    if (desc.typeName === 'google.protobuf.Struct') {return fromJson(desc, { a: pick(JSON_VALUES), b: 'x' });}
    if (desc.typeName === 'google.protobuf.Value') {return fromJson(desc, pick(JSON_VALUES));}
    const value = (kind, field) => {
        if (kind === 'scalar') {return scalar(field.scalar);}
        if (kind === 'enum') {return pick(field.enum.values).number;}
        return reflect(field.message, sample(field.message, depth + 1, sparse));
    };
    const oneofs = new Map(desc.oneofs.map(oneof => [oneof, pick(oneof.fields)]));
    for (const field of desc.fields) {
        if (field.oneof && oneofs.get(field.oneof) !== field) {continue;}
        if (sparse && next(2)) {continue;}
        const kind = field.listKind ?? field.mapKind ?? field.fieldKind;
        if (kind === 'message' && depth >= 1) {continue;}
        if (field.fieldKind === 'list') {
            for (let i = 0; i < 1 + next(2); i++) {r.get(field).add(value(kind, field));}
        } else if (field.fieldKind === 'map') {
            // One entry: Rust writes entries sorted, protobuf-es as inserted.
            r.get(field).set('key', value(kind, field));
        } else {
            r.set(field, value(kind, field));
        }
    }
    return message;
}

const hex = (desc, message) => Buffer.from(toBinary(desc, message)).toString('hex');
const write = [];
for (const desc of messages) {
    for (const sparse of [false, true]) {
        const message = sample(desc, 0, sparse);
        write.push([desc.typeName, hex(desc, message), JSON.stringify(toJson(desc, message))]);
    }
}

const byName = name => messages.find(desc => desc.typeName === `coc.v1.${name}`);
const read = [
    ['DiffRequest', '{}'],
    ['DiffRequest', '[]'],
    ['DiffRequest', 'null'],
    ['DiffRequest', '5'],
    ['DiffRequest', '{"repoId":"r","unknown":{"x":[1]}}'],
    ['DiffRequest', '{"repo_id":"r","old_path":"p"}'],
    ['DiffRequest', '{"repo_id":"r","repoId":"s"}'],
    ['DiffRequest', '{"repoId":null,"full":null}'],
    ['DiffRequest', '{"repoId":5}'],
    ['DiffRequest', '{"full":"true"}'],
    ['DiffRequest', '{"full":1}'],
    ['DiffRequest', '{"stage":"CHANGE_STAGE_STAGED"}'],
    ['DiffRequest', '{"stage":"CHANGE_STAGE_UNSPECIFIED"}'],
    ['DiffRequest', '{"stage":2}'],
    ['DiffRequest', '{"stage":"STAGED"}'],
    ['DiffRequest', '{"stage":99}'],
    ['DiffRequest', '{"commitSha":""}'],
    ['DiffRequest', '{"commitSha":null}'],
    ['DiffRequest', '{"commitSha":null,"stage":"CHANGE_STAGE_STAGED"}'],
    ['DiffRequest', '{"commitSha":"a","stage":"CHANGE_STAGE_STAGED"}'],
    ['DiffRequest', '{"formatPatch":{"shas":["a","b"]}}'],
    ['DiffRequest', '{"formatPatch":{"shas":"a"}}'],
    ['DiffRequest', '{"formatPatch":{"shas":[null]}}'],
    ['DiffRequest', '{"formatPatch":{"shas":null}}'],
    ['ListCommitsRequest', '{"pageSize":50}'],
    ['ListCommitsRequest', '{"pageSize":50.0}'],
    ['ListCommitsRequest', '{"pageSize":5e1}'],
    ['ListCommitsRequest', '{"pageSize":"50"}'],
    ['ListCommitsRequest', '{"pageSize":1.5}'],
    ['ListCommitsRequest', '{"pageSize":2147483648}'],
    ['ListCommitsRequest', '{"pageSize":-1}'],
    ['ListCommitsRequest', '{"query":"\\ud83d\\ude00 \\u0000"}'],
    ['Attachment', '{"sizeBytes":"10000000000"}'],
    ['Attachment', '{"sizeBytes":10}'],
    ['Attachment', '{"sizeBytes":"010"}'],
    ['Attachment', '{"sizeBytes":"9223372036854775808"}'],
    ['Attachment', '{"sizeBytes":1.5}'],
    ['Attachment', '{"data":"AAH+/w=="}'],
    ['Attachment', '{"data":"AAH-_w"}'],
    ['Attachment', '{"data":"*"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20.123Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20+01:00"}'],
    ['Commit', '{"committedAt":"2023-11-14"}'],
    ['Commit', '{"committedAt":"2023-13-14T22:13:20Z"}'],
    ['Commit', '{"committedAt":"0000-01-01T00:00:00Z"}'],
    ['Commit', '{"committedAt":1700000000}'],
    ['UpdateRepoRequest', '{"updateMask":"name,rootPath"}'],
    ['UpdateRepoRequest', '{"updateMask":""}'],
    ['UpdateRepoRequest', '{"updateMask":"root_path"}'],
    ['UpdateRepoRequest', '{"updateMask":["name"]}'],
    ['UpdateRepoRequest', '{"updateMask":"a,,B-c"}'],
    ['DiffRequest', '{"repoId":"r","repoId":"s"}'],
    ['DiffRequest', '{"repoId":"r","x":[{"\\u0061":1,"a":2}]}'],
    ['DiffRequest', '{"repoId":[1,2]}'],
    ['DiffRequest', '{"repoId":{}}'],
    ['DiffRequest', '{"repoId":-0.5}'],
    ['DiffRequest', '{"stage":1.5}'],
    ['DiffRequest', '{"stage":true}'],
    ['DiffRequest', '{"stage":3000000000}'],
    ['DiffRequest', '{"stage":null,"commitSha":"a"}'],
    ['DiffRequest', '{"formatPatch":null,"commitSha":"a"}'],
    ['DiffRequest', '{"formatPatch":"a \\"long\\" text"}'],
    ['DiffRequest', '{"formatPatch":"a text that is longer than thirty characters"}'],
    ['DiffRequest', '{"formatPatch":{"shas":["a",5]}}'],
    ['ListCommitsRequest', '{"pageSize":" 50"}'],
    ['ListCommitsRequest', '{"pageSize":"0x10"}'],
    ['ListCommitsRequest', '{"pageSize":""}'],
    ['ListCommitsRequest', '{"pageSize":"Infinity"}'],
    ['ListCommitsRequest', '{"pageSize":1e30}'],
    ['ListCommitsRequest', '{"pageSize":"many"}'],
    ['ListExtensionsRequest', '{"kinds":["EXTENSION_KIND_PLUGIN","NEWER",2]}'],
    ['ListExtensionsRequest', '{"kinds":["EXTENSION_KIND_PLUGIN",null]}'],
    ['ListExtensionsRequest', '{"kinds":[1,3000000000]}'],
    ['ListExtensionsRequest', '{"kinds":[1,[2]]}'],
    ['Attachment', '{"sizeBytes":""}'],
    ['Attachment', '{"sizeBytes":" 0x1F "}'],
    ['Attachment', '{"sizeBytes":"-0"}'],
    ['Attachment', '{"sizeBytes":"+5"}'],
    ['Attachment', '{"sizeBytes":"ten"}'],
    ['Attachment', '{"sizeBytes":1e20}'],
    ['Attachment', '{"sizeBytes":true}'],
    ['Attachment', '{"data":"AAH+\\n/w"}'],
    ['Attachment', '{"data":"AA==AAH-"}'],
    ['Attachment', '{"data":"A"}'],
    ['Attachment', '{"data":5}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20.1234567890Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20.Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20.5-05:30"}'],
    ['Commit', '{"committedAt":"2023-02-31T22:13:20Z"}'],
    ['Commit', '{"committedAt":"2023-02-32T22:13:20Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T24:00:00Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:60Z"}'],
    ['Commit', '{"committedAt":"2023-11-14T22:13:20+25:00"}'],
    ['Commit', '{"committedAt":"1969-12-31T23:59:59.5Z"}'],
    ['QuotaSnapshot', '{"usedRequests":"1.5","overage":"NaN"}'],
    ['QuotaSnapshot', '{"usedRequests":"1e999"}'],
    ['QuotaSnapshot', '{"usedRequests":false}'],
    ['CommentTarget', '{"params":{"a":"b","c":5}}'],
    ['CommentTarget', '{"params":{"a":null}}'],
    ['CommentTarget', '{"params":[]}'],
    ['ListCommentsResponse', '{"counts":{"a":"7","b":"x"}}'],
    ['ChatList', '{"readAt":{"a":"2023-11-14T22:13:20Z","b":5}}'],
    ['Chat', '{"metadata":[1]}'],
    ['Project', `{"unknown":${'['.repeat(90)}${']'.repeat(90)}}`],
].map(([name, json]) => {
    const desc = byName(name);
    try {
        return [desc.typeName, json, hex(desc, fromJsonString(desc, json, { ignoreUnknownFields: true }))];
    } catch (error) {
        return [desc.typeName, json, null, error.message];
    }
});

const lines = rows => rows.map(row => ' ' + JSON.stringify(row)).join(',\n');
fs.writeFileSync(outFile, `{"write":[\n${lines(write)}\n],"read":[\n${lines(read)}\n]}\n`);
