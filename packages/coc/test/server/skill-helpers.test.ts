import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { parseSkillMd } from '@plusplusoneplusplus/coc-native';
import {
    readInstalledSkills,
    getSkillDetail,
} from '../../src/server/skills/skill-handler';

/** The description parsed from frontmatter text, as the native parser reads it. */
const parseYamlDescription = (frontmatter: string) => parseSkillMd(`---\n${frontmatter}\n---\n`).description;
/** The description of a whole SKILL.md. */
const extractDescriptionFromMarkdown = (content: string) => parseSkillMd(content).description;

describe('native skill helpers', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-helpers-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // ── parseSkillMd ─────────────────────────────────────────

    describe('parseSkillMd', () => {
        it('parses frontmatter with all fields', () => {
            const md = [
                '---',
                'description: A test skill',
                'version: 2.0.0',
                'variables: ["input", "output"]',
                'output: ["result"]',
                '---',
                '# Instructions',
                'Do stuff.',
            ].join('\n');

            const result = parseSkillMd(md);
            expect(result.description).toBe('A test skill');
            expect(result.version).toBe('2.0.0');
            expect(result.variables).toEqual(['input', 'output']);
            expect(result.output).toEqual(['result']);
            expect(result.promptBody).toContain('# Instructions');
        });

        it('falls back to extractDescriptionFromMarkdown when no frontmatter', () => {
            const md = '# My Skill\nThis is the description.\nMore text.';
            const result = parseSkillMd(md);
            expect(result.description).toBe('This is the description.');
            expect(result.promptBody).toBe(md.trim());
        });

        it('returns undefined fields for empty content', () => {
            const result = parseSkillMd('');
            expect(result.description).toBeUndefined();
            expect(result.version).toBeUndefined();
            expect(result.promptBody).toBeUndefined();
        });
    });

    // ── parseYamlDescription ─────────────────────────────────

    describe('parseYamlDescription', () => {
        it('parses single-line description', () => {
            expect(parseYamlDescription('description: A simple skill')).toBe('A simple skill');
        });

        it('parses block literal (|) multiline description', () => {
            const fm = [
                'name: humanizer',
                'description: |',
                '  Remove signs of AI-generated writing.',
                '  Based on Wikipedia guide.',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBe(
                'Remove signs of AI-generated writing.\nBased on Wikipedia guide.'
            );
        });

        it('parses block folded (>) multiline description', () => {
            const fm = [
                'name: test',
                'description: >',
                '  This is a long',
                '  description that folds.',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBe(
                'This is a long description that folds.'
            );
        });

        it('handles strip chomping indicator (|-)', () => {
            const fm = [
                'description: |-',
                '  Stripped trailing newline.',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBe('Stripped trailing newline.');
        });

        it('handles keep chomping indicator (|+)', () => {
            const fm = [
                'description: |+',
                '  Keep trailing newline.',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBe('Keep trailing newline.');
        });

        it('stops collecting at non-indented line', () => {
            const fm = [
                'description: |',
                '  First line.',
                '  Second line.',
                'version: 1.0',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBe('First line.\nSecond line.');
        });

        it('returns undefined for empty block scalar', () => {
            const fm = [
                'description: |',
                'version: 1.0',
            ].join('\n');
            expect(parseYamlDescription(fm)).toBeUndefined();
        });

        it('returns undefined when no description field', () => {
            expect(parseYamlDescription('name: test\nversion: 1.0')).toBeUndefined();
        });

        it('handles CRLF line endings', () => {
            const fm = 'description: |\r\n  Line one.\r\n  Line two.\r\nversion: 1.0';
            expect(parseYamlDescription(fm)).toBe('Line one.\nLine two.');
        });
    });

    // ── parseSkillMd with block scalar ───────────────────────

    describe('parseSkillMd with block scalar description', () => {
        it('parses frontmatter with block literal description', () => {
            const md = [
                '---',
                'name: humanizer',
                'version: 2.2.0',
                'description: |',
                '  Remove signs of AI-generated writing from text.',
                '  Use when editing or reviewing text.',
                '---',
                '',
                '# Humanizer',
            ].join('\n');

            const result = parseSkillMd(md);
            expect(result.description).toBe(
                'Remove signs of AI-generated writing from text.\nUse when editing or reviewing text.'
            );
            expect(result.version).toBe('2.2.0');
            expect(result.promptBody).toContain('# Humanizer');
        });

        it('parses frontmatter with block folded description', () => {
            const md = [
                '---',
                'description: >',
                '  A long description',
                '  that gets folded.',
                '---',
                '',
                'Body text.',
            ].join('\n');

            const result = parseSkillMd(md);
            expect(result.description).toBe('A long description that gets folded.');
        });
    });

    // ── extractDescriptionFromMarkdown with block scalar ─────

    describe('extractDescriptionFromMarkdown with block scalar', () => {
        it('extracts block literal description from frontmatter', () => {
            const md = [
                '---',
                'description: |',
                '  Multi-line description.',
                '  Second line.',
                '---',
                '# Heading',
            ].join('\n');
            expect(extractDescriptionFromMarkdown(md)).toBe(
                'Multi-line description.\nSecond line.'
            );
        });
    });

    // ── extractDescriptionFromMarkdown ───────────────────────

    describe('extractDescriptionFromMarkdown', () => {
        it('extracts from frontmatter description field', () => {
            const md = '---\ndescription: From FM\n---\n# Heading\nBody';
            expect(extractDescriptionFromMarkdown(md)).toBe('From FM');
        });

        it('extracts first non-heading line when no frontmatter', () => {
            expect(extractDescriptionFromMarkdown('# Title\nSome text')).toBe('Some text');
        });

        it('truncates long descriptions to 100 chars', () => {
            const long = 'A'.repeat(150);
            const result = extractDescriptionFromMarkdown(long);
            expect(result).toBe('A'.repeat(97) + '...');
        });

        it('returns undefined for empty content', () => {
            expect(extractDescriptionFromMarkdown('')).toBeUndefined();
        });

        it('skips headings, fences, and delimiters', () => {
            const md = '# H1\n---\n```code```\nActual desc';
            expect(extractDescriptionFromMarkdown(md)).toBe('Actual desc');
        });
    });

    // ── references / scripts file lists ──────────────────────

    describe('skill file lists', () => {
        it('lists sorted file names and skips subfolders', async () => {
            const refs = path.join(tmpDir, 'files-skill', 'references');
            fs.mkdirSync(path.join(refs, 'subdir'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'files-skill', 'SKILL.md'), 'x');
            fs.writeFileSync(path.join(refs, 'b.txt'), '');
            fs.writeFileSync(path.join(refs, 'a.txt'), '');
            expect((await getSkillDetail(tmpDir, 'files-skill'))!.references).toEqual(['a.txt', 'b.txt']);
        });

        it('lists nothing for a missing subfolder', async () => {
            fs.mkdirSync(path.join(tmpDir, 'bare'));
            fs.writeFileSync(path.join(tmpDir, 'bare', 'SKILL.md'), 'x');
            expect(await getSkillDetail(tmpDir, 'bare')).toMatchObject({ references: [], scripts: [] });
        });
    });

    // ── readInstalledSkills ──────────────────────────────────

    describe('readInstalledSkills', () => {
        it('lists skills with SKILL.md', async () => {
            const skillDir = path.join(tmpDir, 'my-skill');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(
                path.join(skillDir, 'SKILL.md'),
                '---\ndescription: Hello\nversion: 1.0\n---\nBody',
            );

            const skills = await readInstalledSkills(tmpDir);
            expect(skills).toHaveLength(1);
            expect(skills[0].name).toBe('my-skill');
            expect(skills[0].description).toBe('Hello');
        });

        it('skips directories without SKILL.md', async () => {
            fs.mkdirSync(path.join(tmpDir, 'no-skill'));
            expect(await readInstalledSkills(tmpDir)).toHaveLength(0);
        });

        it('returns empty for non-existent path', async () => {
            expect(await readInstalledSkills(path.join(tmpDir, 'missing'))).toEqual([]);
        });
    });

    // ── getSkillDetail ───────────────────────────────────────

    describe('getSkillDetail', () => {
        it('returns skill detail with references and scripts', async () => {
            const skillDir = path.join(tmpDir, 'detail-skill');
            fs.mkdirSync(skillDir);
            fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\ndescription: Detailed\n---\n');
            const refsDir = path.join(skillDir, 'references');
            fs.mkdirSync(refsDir);
            fs.writeFileSync(path.join(refsDir, 'ref.md'), '');
            const scriptsDir = path.join(skillDir, 'scripts');
            fs.mkdirSync(scriptsDir);
            fs.writeFileSync(path.join(scriptsDir, 'run.sh'), '');

            const skill = await getSkillDetail(tmpDir, 'detail-skill');
            expect(skill).not.toBeNull();
            expect(skill!.name).toBe('detail-skill');
            expect(skill!.description).toBe('Detailed');
            expect(skill!.references).toEqual(['ref.md']);
            expect(skill!.scripts).toEqual(['run.sh']);
        });

        it('returns null when SKILL.md missing', async () => {
            fs.mkdirSync(path.join(tmpDir, 'empty'));
            expect(await getSkillDetail(tmpDir, 'empty')).toBeNull();
        });
    });

});
