import * as path from 'path';

/**
 * Where forge ships its bundled skills (`resources/bundled-skills`). The
 * registry, installs and updates over it live in coc-native.
 */
export function getBundledSkillsPath(): string {
    return path.join(__dirname, '../../resources/bundled-skills');
}

/** Where forge ships the My Work skills (`resources/my-work-skills`). */
export function getMyWorkSkillsPath(): string {
    return path.join(__dirname, '../../resources/my-work-skills');
}
