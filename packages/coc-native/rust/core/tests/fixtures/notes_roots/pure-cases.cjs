// Inputs for the `pure` section of golden.json (see generate-golden.cjs).
// Every path is absolute for its flavour, or a relative path joined onto one,
// so no case depends on the working directory.
const posixOptions = [
    { dataDir: '/data', rootPath: '/my/repo', workspaceId: 'ws-test' },
    { dataDir: '/home/me/.coc/', rootPath: '/home/me/src/repo/', workspaceId: 'ws-v2-abc' },
    { dataDir: '/data/../x/./y', rootPath: '/repo/./a/..', workspaceId: '../escape' },
    { dataDir: 'relative/data', rootPath: '/', workspaceId: 'a/b' },
    { dataDir: '', rootPath: '/repo', workspaceId: '' },
    { dataDir: '/', rootPath: '//double', workspaceId: 'ws' },
    { dataDir: '/with space/é', rootPath: '/r😀', workspaceId: 'ünï' },
];

const posixAdditional = [
    [],
    ['.vscode/tasks'],
    ['plans', '/abs/plans', '../outside', 'a/./b/../c', 'plans/'],
    ['', '.', '..', '/', '//x'],
    ['a\\b', 'C:\\x', 'C:x'],
];

const win32Options = [
    { dataDir: 'C:\\Users\\me\\.coc', rootPath: 'C:\\src\\repo', workspaceId: 'ws-test' },
    { dataDir: 'C:/Users/me/.coc/', rootPath: 'c:/src/Repo/', workspaceId: 'ws-v2-abc' },
    { dataDir: 'D:\\data\\..\\x\\.\\y', rootPath: 'D:\\repo\\a\\..', workspaceId: '..\\escape' },
    { dataDir: '\\\\server\\share\\coc', rootPath: '\\\\server\\share\\repo', workspaceId: 'a/b' },
    { dataDir: 'C:\\', rootPath: 'C:\\', workspaceId: 'ws' },
    { dataDir: 'relative\\data', rootPath: 'E:\\RUNNER~1\\Temp\\r', workspaceId: '' },
    { dataDir: 'C:\\with space\\é', rootPath: 'C:\\r😀', workspaceId: 'ünï' },
];

const win32Additional = [
    [],
    ['.vscode/tasks'],
    ['Plans', 'D:\\abs\\plans', '..\\outside', 'a\\.\\b\\..\\c', 'plans\\', 'C:/fwd/slash/'],
    ['', '.', '..', '\\\\server\\share\\x'],
    ['c:\\Lower', 'a/b\\c', 'C:\\'],
];

const comparisonPosix = [
    '/Repo/Plans', '/repo/plans', '/repo/./a/../b/', '/repo//x', '', '.', 'C:\\Repo\\Plans', 'c:/repo/plans/',
    '/İstanbul', '/ΣΑΣ', '/ΌΣΟΣ ΣΑ', '/ẞ', '/Ⅻ', '/Ａ', '/Ǆ', '/😀Ab',
];

const comparisonWin32 = [
    'C:\\Repo\\Plans', 'c:\\repo\\plans', 'C:/Repo/Plans/', 'C:\\repo\\.\\a\\..\\b\\', 'c:\\', 'C:',
    '\\\\Server\\Share\\X', '//server/share/x', '', 'C:\\İstanbul', 'C:\\ΣΑΣ', 'C:\\ΌΣΟΣ ΣΑ', 'C:\\ẞ', 'C:\\Ⅻ',
    'C:\\Ａ', 'C:\\Ǆ', 'C:\\😀Ab', '\\\\?\\C:\\Repo',
];

const rootPaths = [
    '', ' ', '\t', 'docs', 'docs/notes', 'docs\\notes', 'docs/notes/', 'docs/notes///', 'docs\\\\', 'a/b/c/d',
    '/absolute/path', '\\absolute', 'C:\\Users\\foo', 'c:foo', 'C:', '1:\\x', '.', '..', './', '../', '..\\',
    '../outside', 'docs/../../etc', 'a/..', 'a/../b', 'a/..b', 'a..', '...', '.hidden', 'a/./b', '/',
    'a'.repeat(500), 'a'.repeat(501), '😀'.repeat(250), '😀'.repeat(251), 'é'.repeat(500), 'é'.repeat(501),
    'a b/ü/😀', 'a:b', 'x/C:/y', '~/notes', 'notes?*<>|', 'tab\there', 'nul\u0000x', '\ufeffbom', '\u00a0nbsp',
];

module.exports = {
    posix: {
        taskRootOptions: posixOptions,
        additionalTaskPaths: posixAdditional,
        comparisonPaths: comparisonPosix,
    },
    win32: {
        taskRootOptions: win32Options,
        additionalTaskPaths: win32Additional,
        comparisonPaths: comparisonWin32,
    },
    rootPaths,
};
