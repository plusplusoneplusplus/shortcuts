import { describe, expect, it } from 'vitest';
import * as native from '../src';
import * as browser from '@plusplusoneplusplus/coc-shared/path-utils';
import { ErrorCode as CoreErrorCode, WorkflowErrorCode as CoreWorkflowErrorCode } from '@plusplusoneplusplus/coc-core/errors/error-codes';
import { renderBaseTypes } from '../scripts/base-types.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('coc-base native boundary', () => {
    const paths = [
        '', '/', 'C:', 'C:\\', 'D:/repo/', '/home/user/repo//', 'relative\\path',
        '\\\\wsl$\\Ubuntu', '\\\\WSL.LOCALHOST\\Ubuntu\\home\\user\\repo',
        '//wsl$/Ubuntu/home', '\\\\server\\share\\', '\\\\wsl$\\Ubuntu\n\\home',
        'C:\\a\nb', 'C:\\a\n', '/repo/\ud800\\\udfff/', 'C:\\\ud800\\file',
        '\\\\wsl$\\\ud800\\repo\\\udfff', '/repo/\udb80\udc00/😀',
    ];
    for (const name of [
        'toForwardSlashes', 'isWindowsDrivePath', 'isLinuxAbsolutePath', 'isWslUncPath',
        'getWslUncRoot', 'parseWslUncPath', 'trimTrailingPathSeparators',
        'windowsPathToWslPath', 'toNativePath',
    ] as const) {
        it(`${name} matches the browser implementation`, () => {
            for (const path of paths) expect(native[name](path), JSON.stringify(path)).toEqual(browser[name](path));
        });
    }
    it('toWslUncPath preserves UTF-16 and JavaScript whitespace rules', () => {
        for (const path of paths) {
            for (const distro of [undefined, null, '', ' Ubuntu ', '\ufeffDebian\ufeff', '\u0085Ubuntu', '\ud800']) {
                expect(native.toWslUncPath(path, distro)).toBe(browser.toWslUncPath(path, distro));
            }
        }
    });
    it('generates the exact error constants and keeps system-error mapping in Rust', () => {
        expect(native.ErrorCode).toEqual(CoreErrorCode);
        expect(native.WorkflowErrorCode).toEqual(CoreWorkflowErrorCode);
        expect(native.mapSystemErrorCode('ENOENT')).toBe(CoreErrorCode.FILE_NOT_FOUND);
        expect(native.mapSystemErrorCode('EPERM')).toBe(CoreErrorCode.PERMISSION_DENIED);
        expect(native.mapSystemErrorCode('ESOCKETTIMEDOUT')).toBe(CoreErrorCode.TIMEOUT);
        expect(native.mapSystemErrorCode('EAI_AGAIN')).toBe(CoreErrorCode.AI_INVOCATION_FAILED);
        expect(native.mapSystemErrorCode('EISDIR')).toBe(CoreErrorCode.FILE_SYSTEM_ERROR);
        expect(native.mapSystemErrorCode('other')).toBe(CoreErrorCode.UNKNOWN);
    });
    it('committed code and API forwarding are generated from the bindings', () => {
        const root = resolve(__dirname, '..');
        const generated = renderBaseTypes(readFileSync(resolve(root, 'src/native-bindings.ts'), 'utf8'));
        expect(readFileSync(resolve(root, 'src/generated-base.ts'), 'utf8')).toBe(generated.native);
        expect(readFileSync(resolve(root, 'src/generated-base-functions.ts'), 'utf8')).toBe(generated.functions);
        expect(readFileSync(resolve(root, '../coc-core/src/errors/generated-codes.ts'), 'utf8')).toBe(generated.codes);
    });
    it('rejects malformed WSL contexts at the boundary', () => {
        expect(() => native.translatePathForExecution('/home', { kind: 'wsl' }))
            .toThrow('WSL context requires linuxWorkingDirectory');
    });
    it('path resolvers accept an omitted or array segment argument', () => {
        const base = '\\\\wsl$\\Ubuntu\\repo';
        expect(native.resolvePathInExecutionContext(base)).toBe('/repo');
        expect(native.resolvePathInExecutionContext(base, ['src', '/file/'])).toBe('/repo/src/file');
        expect(native.resolvePathInExecutionContext(base, ['src', '../file'])).toBe('/repo/src/../file');
    });
});
