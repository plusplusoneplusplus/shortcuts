import { describe, expect, it } from 'vitest';
import { classifyExtensionCanvasNavigation, extensionCanvasUrl, isExtensionCanvasPermissionGranted } from '../src/extension-canvas-policy';

describe('extension canvas URL policy', () => {
    it('accepts only credential-free HTTP loopback instance URLs', () => {
        expect(extensionCanvasUrl('http://127.0.0.1:8123')).toBe('http://127.0.0.1:8123/');
        // Dev servers such as Vite print localhost; the Copilot app renders these as well.
        expect(extensionCanvasUrl('http://localhost:5173/app')).toBe('http://localhost:5173/app');
        expect(extensionCanvasUrl('http://LOCALHOST:5173/')).toBe('http://localhost:5173/');
        expect(extensionCanvasUrl('http://[::1]:8123/')).toBe('http://[::1]:8123/');
        expect(extensionCanvasUrl('http://127.0.0.2:8123/')).toBe('http://127.0.0.2:8123/');
        for (const value of [
            null, {}, '', 'not a url', 'https://127.0.0.1:8123/', 'https://localhost:8123/',
            'http://127.0.0.1.example.test/', 'http://localhost.example.test/', 'http://sub.localhost/',
            'http://128.0.0.1/', 'http://0.0.0.0:8123/', 'http://[::]:8123/', 'http://[::ffff:7f00:1]/',
            'http://10.0.0.1/', 'http://user:password@127.0.0.1:8123/', 'http://user@localhost:8123/',
            'file:///index.html', 'http://127.0.0.1:8123/\nfoo',
        ]) expect(extensionCanvasUrl(value)).toBeUndefined();
    });

    it('compares exact origins including port and scheme, not paths or hashes', () => {
        const initial = 'http://127.0.0.1:8123/index';
        expect(classifyExtensionCanvasNavigation('http://127.0.0.1:8123/other?q=1#hash', initial)).toBe('allow');
        for (const value of ['http://127.0.0.1:9123/', 'https://127.0.0.1:8123/', 'https://example.test/']) {
            expect(classifyExtensionCanvasNavigation(value, initial)).toBe('external');
        }
        for (const value of ['about:blank', 'javascript:alert(1)', 'data:text/html,test', 'file:///index.html', '/relative', 'https://user@example.test/']) {
            expect(classifyExtensionCanvasNavigation(value, initial)).toBe('deny');
        }
        expect(classifyExtensionCanvasNavigation(initial, 'https://example.test/')).toBe('deny');
    });

    it('treats other loopback names as other origins', () => {
        const initial = 'http://localhost:5173/';
        expect(classifyExtensionCanvasNavigation('http://localhost:5173/assets/app.js', initial)).toBe('allow');
        for (const value of ['http://127.0.0.1:5173/', 'http://[::1]:5173/', 'http://localhost:5174/']) {
            expect(classifyExtensionCanvasNavigation(value, initial)).toBe('external');
        }
    });
});

describe('extension canvas page permissions', () => {
    it('grants clipboard writes, fullscreen and pointer lock only', () => {
        for (const permission of ['clipboard-sanitized-write', 'fullscreen', 'pointerLock']) {
            expect(isExtensionCanvasPermissionGranted(permission)).toBe(true);
        }
        for (const permission of ['clipboard-read', 'camera', 'media', 'geolocation', 'notifications', 'midi', 'openExternal', '', undefined, null, 42]) {
            expect(isExtensionCanvasPermissionGranted(permission)).toBe(false);
        }
    });
});
