import { describe, expect, it } from 'vitest';
import { opensExternally, parseServerUrl, serverLabel } from '../src/core/server';

describe('parseServerUrl', () => {
  it('keeps an explicit scheme and strips trailing slashes', () => {
    expect(parseServerUrl('https://pc-4000.usw2.devtunnels.ms/')).toBe('https://pc-4000.usw2.devtunnels.ms');
  });

  it('assumes http for loopback and LAN hosts and https otherwise', () => {
    expect(parseServerUrl('localhost:4000')).toBe('http://localhost:4000');
    expect(parseServerUrl('192.168.1.20:4000')).toBe('http://192.168.1.20:4000');
    expect(parseServerUrl('172.20.0.5:4000')).toBe('http://172.20.0.5:4000');
    expect(parseServerUrl('mybox.local:4000')).toBe('http://mybox.local:4000');
    expect(parseServerUrl('pc-4000.usw2.devtunnels.ms')).toBe('https://pc-4000.usw2.devtunnels.ms');
    expect(parseServerUrl('172.40.0.5')).toBe('https://172.40.0.5');
  });

  it('keeps a path prefix', () => {
    expect(parseServerUrl('https://host.example/coc/')).toBe('https://host.example/coc');
  });

  it('reads a coc://connect link', () => {
    const link = `coc://connect?url=${encodeURIComponent('https://pc-4000.usw2.devtunnels.ms')}`;
    expect(parseServerUrl(link)).toBe('https://pc-4000.usw2.devtunnels.ms');
  });

  it('rejects empty input, other schemes and links without a URL', () => {
    expect(() => parseServerUrl('  ')).toThrow(/server URL/);
    expect(() => parseServerUrl('ftp://host')).toThrow(/http/);
    expect(() => parseServerUrl('coc://connect')).toThrow(/no server URL/);
  });
});

describe('serverLabel', () => {
  it('shows the host', () => {
    expect(serverLabel('https://pc-4000.usw2.devtunnels.ms')).toBe('pc-4000.usw2.devtunnels.ms');
    expect(serverLabel('not a url')).toBe('not a url');
  });
});

describe('opensExternally', () => {
  const server = 'https://pc-4000.usw2.devtunnels.ms';

  it('keeps dashboard pages in the app', () => {
    expect(opensExternally(`${server}/#repos/abc`, server)).toBe(false);
    expect(opensExternally('/relative', server)).toBe(false);
  });

  it('sends other sites and non-web schemes outside', () => {
    expect(opensExternally('https://github.com/o/r/pull/1', server)).toBe(true);
    expect(opensExternally('mailto:someone@example.com', server)).toBe(true);
    expect(opensExternally('https://pc-4001.usw2.devtunnels.ms', server)).toBe(true);
  });
});
