import { describe, expect, it } from 'vitest';
import { parseConnection, tunnelHeaders, TUNNEL_AUTH_HEADER } from '../src/core/connection';

describe('parseConnection', () => {
  it('keeps an explicit scheme and strips trailing slashes', () => {
    expect(parseConnection('https://pc-4000.usw2.devtunnels.ms/')).toEqual({ baseUrl: 'https://pc-4000.usw2.devtunnels.ms' });
  });

  it('assumes http for loopback and LAN hosts and https otherwise', () => {
    expect(parseConnection('localhost:4000').baseUrl).toBe('http://localhost:4000');
    expect(parseConnection('192.168.1.20:4000').baseUrl).toBe('http://192.168.1.20:4000');
    expect(parseConnection('172.20.0.5:4000').baseUrl).toBe('http://172.20.0.5:4000');
    expect(parseConnection('mybox.local:4000').baseUrl).toBe('http://mybox.local:4000');
    expect(parseConnection('pc-4000.usw2.devtunnels.ms').baseUrl).toBe('https://pc-4000.usw2.devtunnels.ms');
    expect(parseConnection('172.40.0.5').baseUrl).toBe('https://172.40.0.5');
  });

  it('keeps a path prefix', () => {
    expect(parseConnection('https://host.example/coc/').baseUrl).toBe('https://host.example/coc');
  });

  it('attaches a trimmed token and drops a blank one', () => {
    expect(parseConnection('localhost:4000', '  abc  ')).toEqual({ baseUrl: 'http://localhost:4000', tunnelToken: 'abc' });
    expect(parseConnection('localhost:4000', '   ')).toEqual({ baseUrl: 'http://localhost:4000' });
  });

  it('reads a coc:// pairing link', () => {
    const link = `coc://connect?url=${encodeURIComponent('https://pc-4000.usw2.devtunnels.ms')}&token=tok123`;
    expect(parseConnection(link)).toEqual({ baseUrl: 'https://pc-4000.usw2.devtunnels.ms', tunnelToken: 'tok123' });
  });

  it('rejects empty input, other schemes and pairing links without a URL', () => {
    expect(() => parseConnection('  ')).toThrow(/server URL/);
    expect(() => parseConnection('ftp://host')).toThrow(/http/);
    expect(() => parseConnection('coc://connect?token=x')).toThrow(/no server URL/);
  });
});

describe('tunnelHeaders', () => {
  it('formats the Dev Tunnel header and accepts an already prefixed token', () => {
    expect(tunnelHeaders({ tunnelToken: 'abc' })).toEqual({ [TUNNEL_AUTH_HEADER]: 'tunnel abc' });
    expect(tunnelHeaders({ tunnelToken: 'tunnel abc' })).toEqual({ [TUNNEL_AUTH_HEADER]: 'tunnel abc' });
  });

  it('sends nothing without a token', () => {
    expect(tunnelHeaders({})).toEqual({});
    expect(tunnelHeaders({ tunnelToken: ' ' })).toEqual({});
  });
});
