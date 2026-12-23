// Records what js-yaml's own `load` makes of the corpus, as [text, outcome]
// pairs. Run from the repository root:
//   TZ=UTC node packages/coc-native/rust/core/tests/fixtures/js_yaml/generate-golden.cjs
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { HAND_WRITTEN, mutations, outcome } = require('./load-corpus.cjs');

// JSON files read in Rust cannot hold half a surrogate pair, and where js-yaml
// itself crashes (`!!float` on the line above its number) there is no text to pin.
const texts = [...new Set([...HAND_WRITTEN, ...mutations(1500, 1)])].filter(text => text.isWellFormed());
const cases = texts.map(text => [text, outcome(yaml.load, text)]).filter(([, seen]) => !seen.endsWith('is not a function'));
const body = cases.map(item => JSON.stringify(item)).join(',\n');
fs.writeFileSync(path.join(__dirname, 'load-golden.json'), `[\n${body}\n]\n`);
console.log(`${cases.length} cases`);
