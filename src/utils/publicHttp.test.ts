import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Socket } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { fetchPublicUrl, isPublicAddress } from './publicHttp';
import { resolveCanonicalUrl } from './urlUtils';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('proxy-from-env', () => ({ getProxyForUrl: jest.fn() }));
const mockLookup = lookup as unknown as jest.MockedFunction<
  (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>
>;

interface Reply { status: number; location?: string; body?: string; stall?: boolean }
const replies: Reply[] = [];
let requests: Array<{ url: URL; options: http.RequestOptions }>;

function transport(
  url: URL, options: http.RequestOptions, callback: (message: http.IncomingMessage) => void,
): http.ClientRequest {
  requests.push({ url, options });
  const req = new EventEmitter() as http.ClientRequest;
  req.end = (() => {
    queueMicrotask(() => {
      const reply = replies.shift();
      if (!reply) { req.emit('error', new Error('Unexpected connection')); return; }
      const signal = options.signal;
      const abort = () => req.emit('error', new Error('Request aborted'));
      if (reply.stall) {
        signal?.addEventListener('abort', abort, { once: true });
        return;
      }
      const response = Object.assign(new PassThrough(), {
        statusCode: reply.status, headers: { location: reply.location },
      });
      callback(response as unknown as http.IncomingMessage);
      response.end(reply.body ?? '');
    });
    return req;
  }) as http.ClientRequest['end'];
  return req;
}

beforeEach(() => {
  replies.length = 0;
  requests = [];
  mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  jest.mocked(getProxyForUrl).mockReturnValue('');
  jest.spyOn(http, 'request').mockImplementation(transport as unknown as typeof http.request);
  jest.spyOn(https, 'request').mockImplementation(transport as unknown as typeof https.request);
});

afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

test.each([
  '127.0.0.1', '0.0.0.0', '10.1.2.3', '100.64.0.1', '169.254.169.254',
  '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1',
  '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1',
  '2001:db8::1', '2002:7f00:1::', '2001::1', '3fff::1', 'invalid',
])('rejects nonpublic address %s', (address) => {
  expect(isPublicAddress(address)).toBe(false);
});

test.each(['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'])(
  'allows public address %s', (address) => { expect(isPublicAddress(address)).toBe(true); },
);

test.each([
  'http://127.1', 'http://2130706433', 'http://0x7f000001', 'http://[::1]',
  'http://[::ffff:127.0.0.1]', 'file:///etc/passwd', 'ftp://example.com/',
  'https://user:secret@example.com/',
])('blocks unsafe URL before opening a connection: %s', async (url) => {
  await expect(fetchPublicUrl(url)).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

test('blocks a public name with any private DNS answer', async () => {
  mockLookup.mockResolvedValue([
    { address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 },
  ]);
  await expect(fetchPublicUrl('https://mixed.example')).rejects.toThrow('public Internet');
  expect(requests).toHaveLength(0);
});

test('pins direct connection DNS and retains the TLS hostname and verification', async () => {
  replies.push({ status: 200, body: 'public content' });
  await expect(fetchPublicUrl('https://public.example/page')).resolves.toMatchObject({
    status: 200, body: 'public content',
  });
  const request = requests[0];
  expect(request.url.hostname).toBe('public.example');
  const agent = request.options.agent as https.Agent;
  expect(agent.options.rejectUnauthorized).toBe(true);
  const callback = jest.fn();
  agent.options.lookup!('public.example', { all: true }, callback);
  expect(callback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test('pins the proxy CONNECT destination and keeps the original TLS name', async () => {
  jest.mocked(getProxyForUrl).mockReturnValue('https://proxy.example:443');
  const connect = jest.spyOn(HttpsProxyAgent.prototype, 'connect').mockResolvedValue(new Socket());
  replies.push({ status: 200 });
  await fetchPublicUrl('https://public.example');
  const agent = requests[0].options.agent as HttpsProxyAgent<string>;
  await agent.connect(new EventEmitter() as http.ClientRequest, {
    secureEndpoint: true, host: 'public.example', port: 443,
  });
  expect(connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    host: '93.184.216.34', servername: 'public.example', rejectUnauthorized: true,
  }));
  expect(getProxyForUrl).toHaveBeenCalledWith('https://public.example/');
});

test('validates relative and cross-host redirects and rejects internal redirect targets', async () => {
  replies.push(
    { status: 302, location: '/next' },
    { status: 301, location: 'https://second.example/landing' },
    { status: 200, body: 'done' },
  );
  await expect(fetchPublicUrl('https://first.example')).resolves.toMatchObject({
    url: 'https://second.example/landing', body: 'done',
  });
  replies.push({ status: 302, location: 'http://169.254.169.254/latest/meta-data' });
  await expect(fetchPublicUrl('https://first.example')).rejects.toThrow('public Internet');
  expect(requests).toHaveLength(4);
});

test('rechecks DNS on every hop, including redirects to the same host', async () => {
  mockLookup
    .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
  replies.push({ status: 302, location: '/private' });
  await expect(fetchPublicUrl('https://rebind.example')).rejects.toThrow('public Internet');
  expect(requests).toHaveLength(1);
});

test('caps redirects and page size', async () => {
  replies.push(...Array.from({ length: 11 }, () => ({ status: 302, location: '/loop' })));
  await expect(fetchPublicUrl('https://public.example')).rejects.toThrow('redirect limit');
  replies.push({ status: 200, body: 'too much data' });
  await expect(fetchPublicUrl('https://public.example', { maxBytes: 4 }))
    .rejects.toThrow('size limit');
});

test('bounds DNS and response waits by the same deadline', async () => {
  // Keep the test process alive because AbortSignal.timeout uses an unref'ed timer.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    mockLookup.mockImplementationOnce(() => new Promise(() => {}));
    await expect(fetchPublicUrl('https://slow-dns.example', { timeoutMs: 20 })).rejects.toThrow();
    replies.push({ status: 200, stall: true });
    await expect(fetchPublicUrl('https://slow-site.example', { timeoutMs: 20 })).rejects.toThrow();
  } finally { clearInterval(keepAlive); }
});

test('canonical URL caller follows redirects, strips tracking, and accepts HEAD rejection', async () => {
  replies.push(
    { status: 302, location: 'https://final.example/docs/?utm_source=x&chapter=1' },
    { status: 405 },
  );
  await expect(resolveCanonicalUrl('public.example')).resolves.toBe('https://final.example/docs?chapter=1');
  expect(requests.every((request) => request.options.method === 'HEAD')).toBe(true);
  await expect(resolveCanonicalUrl('http://127.0.0.1')).resolves.toBeNull();
});
