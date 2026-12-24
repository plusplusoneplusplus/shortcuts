import * as path from 'path';

/**
 * A folder of forge's `resources`. Rust code and agents' own programs read it,
 * and they see no files inside the desktop app's archive, so there it is the
 * copy that the app unpacks beside the archive.
 */
function resources(name: string): string {
    return path.join(__dirname, '../../resources', name).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

/**
 * Where forge ships its bundled skills (`resources/bundled-skills`). The
 * registry, installs and updates over it live in coc-native.
 */
export function getBundledSkillsPath(): string {
    return resources('bundled-skills');
}

/** Where forge ships the My Work skills (`resources/my-work-skills`). */
export function getMyWorkSkillsPath(): string {
    return resources('my-work-skills');
}
