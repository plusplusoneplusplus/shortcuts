import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs dev script without types
import { brandInfoPlist, electronInfoPlistPath } from '../scripts/brand-dev-electron.mjs';

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleDisplayName</key>
	<string>Electron</string>
	<key>CFBundleExecutable</key>
	<string>Electron</string>
	<key>CFBundleName</key>
	<string>Electron</string>
</dict>
</plist>`;

describe('brand-dev-electron', () => {
    it('renames the dev Electron.app to CoC and leaves the executable alone', () => {
        const out = brandInfoPlist(PLIST);
        expect(out).toContain('<key>CFBundleName</key>\n\t<string>CoC</string>');
        expect(out).toContain('<key>CFBundleDisplayName</key>\n\t<string>CoC</string>');
        expect(out).toContain('<key>CFBundleExecutable</key>\n\t<string>Electron</string>');
    });

    it('is a no-op once branded', () => {
        const once = brandInfoPlist(PLIST);
        expect(brandInfoPlist(once)).toBe(once);
    });

    it('adds a missing display name', () => {
        const noDisplay = PLIST.replace('\t<key>CFBundleDisplayName</key>\n\t<string>Electron</string>\n', '');
        const out = brandInfoPlist(noDisplay);
        expect(out).toContain('<key>CFBundleDisplayName</key>\n\t<string>CoC</string>');
        expect(out.match(/CFBundleDisplayName/g)).toHaveLength(1);
    });

    it('finds Info.plist from the Electron binary path', () => {
        expect(electronInfoPlistPath('/x/dist/Electron.app/Contents/MacOS/Electron').replace(/\\/g, '/'))
            .toBe('/x/dist/Electron.app/Contents/Info.plist');
    });
});
