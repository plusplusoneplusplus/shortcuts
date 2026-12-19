// Generates golden.json: messages built and encoded with the TypeScript
// protobuf-es code in packages/coc-api/src/gen, as hex wire bytes.
//   node generate-golden.cjs golden.json
// `tests/wire.rs` decodes each message with the Rust types, checks the fields
// and re-encodes to the same bytes.
'use strict';

const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const apiRoot = path.resolve(__dirname, '../../../../../coc-api');
const outFile = process.argv[2] || path.join(__dirname, 'golden.json');

const bundled = buildSync({
    stdin: {
        contents: `
            import { create, toBinary } from '@bufbuild/protobuf';
            import { timestampFromMs } from '@bufbuild/protobuf/wkt';
            import { ModelChoiceSchema, AttachmentSchema } from './src/gen/coc/v1/common_pb';
            import { SideNoteSchema } from './src/gen/coc/v1/side_note_pb';
            import { QueueTaskSchema } from './src/gen/coc/v1/queue_pb';
            export { create, toBinary, timestampFromMs, ModelChoiceSchema, AttachmentSchema, SideNoteSchema, QueueTaskSchema };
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
const t = m.exports;
const hex = (schema, init) => Buffer.from(t.toBinary(schema, t.create(schema, init))).toString('hex');

const golden = {
    ModelChoice: hex(t.ModelChoiceSchema, { provider: 'copilot', model: 'gpt', effort: 'high', auto: true, effortTier: 'deep' }),
    Attachment: hex(t.AttachmentSchema, { name: 'a.png', mimeType: 'image/png', sizeBytes: 10_000_000_000n, data: new Uint8Array([0, 1, 2, 255]) }),
    SideNote: hex(t.SideNoteSchema, {
        turnIndex: 3,
        anchor: { selectedText: 'sel', contextBefore: 'before', contextAfter: 'after', fingerprint: 'fp' },
        question: 'why?',
        label: 'sel',
        turns: [{ answer: 'one' }, { question: 'more?', answer: 'two' }],
        usedVision: true,
    }),
    QueueTask: hex(t.QueueTaskSchema, {
        id: 'q1',
        chatId: 'c1',
        type: 'chat',
        status: 'queued',
        createdAt: t.timestampFromMs(1700000000123),
        position: -1,
        details: { priority: 'high' },
        images: ['x', 'y'],
    }),
};
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${outFile}`);
