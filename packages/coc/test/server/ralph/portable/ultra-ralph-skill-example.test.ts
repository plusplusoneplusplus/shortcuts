/**
 * The bundled ultra-ralph skill (shipped by forge) shows agents a
 * RALPH_NEEDS_INPUT example; it must stay parseable by CoC's Ralph parser.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractSkillSection } from '@plusplusoneplusplus/coc-native';
import { parseRalphNeedsInput } from '../../../../src/server/ralph/portable';

const SKILL_FILE = path.resolve(__dirname, '../../../../../forge/resources/bundled-skills/ultra-ralph/SKILL.md');

describe('ultra-ralph bundled skill needs-input example', () => {
    it('is accepted by the runtime parser', () => {
        const execution = extractSkillSection(fs.readFileSync(SKILL_FILE, 'utf8'), 'execution');
        const example = execution.match(/RALPH_NEEDS_INPUT\r?\n```json\r?\n[\s\S]*?\r?\n```/);
        expect(example).toBeTruthy();
        expect(parseRalphNeedsInput(example![0]).status).toBe('ok');
    });
});
