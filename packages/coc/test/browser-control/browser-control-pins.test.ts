// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    BROWSER_PINS_TAG, buildBrowserPinsExpression, buildBrowserPinsVisibilityExpression, showBrowserPins,
    type BrowserPin, type BrowserPinsCommand, type BrowserPinsReport,
} from '../../src/browser-control/browser-control-pins';
import type { BrowserControl } from '../../src/browser-control/browser-control-engine';

interface Layer { drawn: Map<string, { button: HTMLButtonElement; element?: Element }> }
const layer = () => (window as Window & { __cocPagePins?: Layer }).__cocPagePins;
const show = (command: BrowserPinsCommand): BrowserPinsReport => window.eval(buildBrowserPinsExpression(command));
const pin = (target: Partial<Extract<BrowserPin['target'], { tag: string }>> = {}, over: Partial<BrowserPin> = {}): BrowserPin =>
    ({ id: 'a', number: 1, state: 'open', target: { selector: '#save', shadowHosts: [], tag: 'button', text: 'Save', ...target }, ...over });
const element = (id = 'a') => layer()!.drawn.get(id)!.element;

beforeEach(() => {
    show({ pins: [] });
    document.body.innerHTML = '<button id="save">Save</button><button class="other">Cancel</button>';
});

describe('browser pins script', () => {
    it('draws one closed host, keeps it across calls and removes it with the last pin', () => {
        expect(show({ pins: [pin(), pin({ selector: '.other', text: 'Cancel' }, { id: 'b', number: 2, state: 'fixed' })] })).toEqual({ gone: [], clicked: [] });
        show({ pins: [pin()] });
        const hosts = document.querySelectorAll(BROWSER_PINS_TAG);
        expect(hosts).toHaveLength(1);
        expect(hosts[0].shadowRoot).toBeNull();
        expect([...layer()!.drawn.keys()]).toEqual(['a']);
        show({ pins: [] });
        expect(document.querySelector(BROWSER_PINS_TAG)).toBeNull();
        expect(layer()).toBeUndefined();
    });

    it('finds a moved element by its tag and text when the selector now names another', () => {
        document.body.innerHTML = '<button id="save">Delete</button><div><button>\n Save </button></div>';
        expect(show({ pins: [pin()] }).gone).toEqual([]);
        expect(element()).toBe(document.querySelector('div button'));
    });

    it('keeps the selected element when only its text changed', () => {
        document.body.innerHTML = '<button id="save">Save changes</button>';
        expect(show({ pins: [pin()] }).gone).toEqual([]);
        expect(element()).toBe(document.getElementById('save'));
    });

    it('never guesses between two matches, and finds the element again when it returns', () => {
        document.body.innerHTML = '<button>Save</button><button>Save</button>';
        expect(show({ pins: [pin()] }).gone).toEqual(['a']);
        document.body.innerHTML = '<a id="save">Save</a>';
        expect(show({ pins: [pin()] }).gone).toEqual(['a']);
        document.body.innerHTML = '<button id="save">Save</button>';
        expect(show({ pins: [pin()] }).gone).toEqual([]);
    });

    it('enters open shadow roots, and reports a missing host as gone', () => {
        document.body.innerHTML = '<x-card></x-card>';
        document.querySelector('x-card')!.attachShadow({ mode: 'open' }).innerHTML = '<button id="save">Save</button>';
        expect(show({ pins: [pin({ shadowHosts: ['x-card'] })] }).gone).toEqual([]);
        show({ pins: [] });
        expect(show({ pins: [pin({ shadowHosts: ['y-card'] })] }).gone).toEqual(['a']);
        show({ pins: [] });
        expect(show({ pins: [pin({ shadowHosts: [null] })] }).gone).toEqual(['a']);
    });

    it('ignores clicks the page makes up', () => {
        show({ pins: [pin()] });
        layer()!.drawn.get('a')!.button.click();
        expect(show({ pins: [pin()] }).clicked).toEqual([]);
    });

    it('hides and shows without a layer present', () => {
        expect(window.eval(buildBrowserPinsVisibilityExpression(false))).toBe(false);
        show({ pins: [pin()] });
        expect(window.eval(buildBrowserPinsVisibilityExpression(false))).toBe(true);
        expect(document.querySelector<HTMLElement>(BROWSER_PINS_TAG)!.style.visibility).toBe('hidden');
        expect(layer()!.drawn.get('a')!.button.style.visibility).toBe('inherit');
    });
});

describe('showBrowserPins', () => {
    const control = (evaluate: BrowserControl['evaluate']) => ({
        frameTree: vi.fn(async () => ({ frame: { id: 'main' } })),
        createIsolatedWorld: vi.fn(async () => 7),
        evaluate: vi.fn(evaluate),
    });

    it('reuses its world, makes a new one after a navigation, and drops unknown ids', async () => {
        let world = 7;
        const fake = control(async (_expression, options) => {
            if (options?.context !== world) throw new Error('Cannot find context with specified id');
            return { value: { gone: ['a', 'zz', 3], clicked: 'x' } };
        });
        const run = () => showBrowserPins(fake as unknown as BrowserControl, { pins: [pin()] });
        expect(await run()).toEqual({ gone: ['a'], clicked: [] });
        await run();
        expect(fake.createIsolatedWorld).toHaveBeenCalledTimes(1);
        world = 8;
        fake.createIsolatedWorld.mockResolvedValue(8);
        expect(await run()).toEqual({ gone: ['a'], clicked: [] });
        expect(fake.createIsolatedWorld).toHaveBeenCalledTimes(2);
    });

    it('touches nothing when there is nothing to draw or remove', async () => {
        const fake = control(async () => ({ value: {} }));
        expect(await showBrowserPins(fake as unknown as BrowserControl, { pins: [] })).toEqual({ gone: [], clicked: [] });
        expect(fake.evaluate).not.toHaveBeenCalled();
        expect(fake.createIsolatedWorld).not.toHaveBeenCalled();
    });
});
