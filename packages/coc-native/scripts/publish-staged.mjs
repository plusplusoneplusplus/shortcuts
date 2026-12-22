import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { publishStaged } from './output-dir.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, '.native-stage');
const moved = publishStaged(stage, root);
if (moved.length > 0) console.log(`native addon: published ${moved.join(', ')}`);
