import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { BrowserApprovedSites } from '../../../src/react/admin/BrowserApprovedSites';
import { rpcError, rpcFetch } from '../../helpers/rpc-fetch';

const KEY = 'browser.approvedSites';

/**
 * The server's `browser.approvedSites` setting over SettingService: `read()`
 * answers each GetSettings with the stored list, `write(sites)` each
 * UpdateSettings (default: store and echo the list).
 */
const read = vi.fn<() => Promise<string[]>>();
const write = vi.fn<(sites: string[]) => Promise<string[]>>();
const fetchMock = rpcFetch({
    'SettingService/GetSettings': async () => ({ values: { [KEY]: await read() } }),
    'SettingService/UpdateSettings': async req => ({ values: { [KEY]: await write(req.values?.[KEY] ?? []) } }),
});
const updates = () => fetchMock.calls.filter(c => c.method === 'SettingService/UpdateSettings');

describe('BrowserApprovedSites', () => {
    beforeEach(() => {
        read.mockReset();
        write.mockReset().mockImplementation(async sites => sites);
        fetchMock.calls.length = 0;
        global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => cleanup());

    it('lists the always-allowed sites from the server setting', async () => {
        read.mockResolvedValueOnce(['bbc.co.uk', 'google.com']);
        render(<BrowserApprovedSites />);
        expect(await screen.findByTestId('browser-approved-site-bbc.co.uk')).toBeDefined();
        expect(screen.getByTestId('browser-approved-site-google.com')).toBeDefined();
        expect(fetchMock.calls[0]).toMatchObject({ url: '/rpc/coc.v1.SettingService/GetSettings', body: { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, keys: [KEY] } });
    });

    it('shows an empty state when no site is saved', async () => {
        read.mockResolvedValueOnce([]);
        render(<BrowserApprovedSites />);
        expect(await screen.findByTestId('browser-approved-sites-empty')).toBeDefined();
    });

    it('removes a site and shows the remaining list', async () => {
        read.mockResolvedValue(['bbc.co.uk', 'google.com']);
        render(<BrowserApprovedSites />);
        fireEvent.click(await screen.findByRole('button', { name: 'Remove google.com' }));
        await vi.waitFor(() => expect(screen.queryByTestId('browser-approved-site-google.com')).toBeNull());
        expect(screen.getByTestId('browser-approved-site-bbc.co.uk')).toBeDefined();
        expect(write).toHaveBeenLastCalledWith(['bbc.co.uk']);
    });

    it('reloads the list when the site was already removed elsewhere', async () => {
        read.mockResolvedValueOnce(['google.com']).mockResolvedValue([]);
        render(<BrowserApprovedSites />);
        fireEvent.click(await screen.findByRole('button', { name: 'Remove google.com' }));
        expect(await screen.findByTestId('browser-approved-sites-empty')).toBeDefined();
        expect(screen.queryByRole('alert')).toBeNull();
        expect(write).not.toHaveBeenCalled();
    });

    it('reports load and remove failures', async () => {
        read.mockRejectedValueOnce(rpcError('internal', 'disk full'));
        render(<BrowserApprovedSites />);
        expect((await screen.findByRole('alert')).textContent).toContain('Could not load always-allowed sites: disk full');
        cleanup();

        read.mockResolvedValue(['google.com']);
        write.mockRejectedValueOnce(rpcError('internal', 'disk full'));
        render(<BrowserApprovedSites />);
        fireEvent.click(await screen.findByRole('button', { name: 'Remove google.com' }));
        expect((await screen.findByRole('alert')).textContent).toContain('Could not remove google.com: disk full');
        expect(screen.getByTestId('browser-approved-site-google.com')).toBeDefined();
    });
    it('previews canonical scope and submits with Enter through the form', async () => {
        read.mockResolvedValue([]);
        render(<BrowserApprovedSites />);
        await screen.findByTestId('browser-approved-sites-empty');
        const input = screen.getByLabelText('URL to always allow') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'https://mail.google.com/inbox' } });
        expect(screen.getByText('Site to trust: google.com')).toBeDefined();
        fireEvent.submit(input.closest('form')!);
        expect(await screen.findByText('Added google.com.')).toBeDefined();
        expect(screen.getByTestId('browser-approved-site-google.com')).toBeDefined();
        expect(input.value).toBe('');
        // The site is stored, not the URL.
        expect(write).toHaveBeenLastCalledWith(['google.com']);
    });

    it('validates unsafe URLs and explains canonical duplicates without writing', async () => {
        read.mockResolvedValueOnce(['example.com']);
        render(<BrowserApprovedSites />);
        await screen.findByTestId('browser-approved-site-example.com');
        const input = screen.getByLabelText('URL to always allow');
        for (const url of ['https://user:pass@example.org', 'file:///tmp/file', 'https://*.example.org', 'https://']) {
            fireEvent.change(input, { target: { value: url } });
            expect(input.getAttribute('aria-invalid')).toBe('true');
            expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
            fireEvent.submit(input.closest('form')!);
        }
        fireEvent.change(input, { target: { value: 'http://sub.EXAMPLE.com:8080/path' } });
        expect(screen.getByText('example.com is already always allowed.')).toBeDefined();
        expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
        expect(fetchMock.calls).toHaveLength(1);
    });

    it.each(['write', 'network', 'response'])('keeps the input and does not claim success on %s failure', async failure => {
        read.mockResolvedValue([]);
        if (failure === 'write') write.mockRejectedValueOnce(rpcError('internal', 'disk full'));
        else if (failure === 'network') write.mockRejectedValueOnce(rpcError('unavailable', 'offline'));
        else write.mockRejectedValueOnce(rpcError('invalid_argument', 'bad value'));
        render(<BrowserApprovedSites />);
        await screen.findByTestId('browser-approved-sites-empty');
        const input = screen.getByLabelText('URL to always allow') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'https://example.com/path' } });
        fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        expect((await screen.findByRole('alert')).textContent).toContain('Could not add site:');
        expect(input.value).toBe('https://example.com/path');
        expect(screen.queryByText('Added example.com.')).toBeNull();
        expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('serializes writes and reports a site the server already holds', async () => {
        let finish!: (value: string[]) => void;
        read.mockResolvedValueOnce(['other.com'])
            .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        render(<BrowserApprovedSites />);
        await screen.findByTestId('browser-approved-site-other.com');
        const input = screen.getByLabelText('URL to always allow');
        fireEvent.change(input, { target: { value: 'https://example.com' } });
        fireEvent.submit(input.closest('form')!);
        fireEvent.submit(input.closest('form')!);
        expect(screen.getByText('Saving site...')).toBeDefined();
        expect((screen.getByRole('button', { name: 'Remove other.com' }) as HTMLButtonElement).disabled).toBe(true);
        await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        // Added elsewhere meanwhile: nothing is written.
        finish(['example.com', 'other.com']);
        expect(await screen.findByText('example.com is already always allowed.')).toBeDefined();
        await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
        expect(updates()).toHaveLength(0);
    });

    it('keeps the saved list when an earlier list read completes late', async () => {
        let finishLoad!: (value: string[]) => void;
        read.mockReturnValueOnce(new Promise(resolve => { finishLoad = resolve; })).mockResolvedValue([]);
        render(<BrowserApprovedSites />);
        fireEvent.change(screen.getByLabelText('URL to always allow'), { target: { value: 'https://example.com' } });
        fireEvent.click(screen.getByRole('button', { name: 'Add' }));
        await screen.findByText('Added example.com.');
        await act(async () => { finishLoad([]); });
        await waitFor(() => expect(screen.getByTestId('browser-approved-site-example.com')).toBeDefined());
        expect(screen.queryByTestId('browser-approved-sites-empty')).toBeNull();
    });

});
