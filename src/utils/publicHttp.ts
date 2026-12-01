import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction, Socket } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  privateAddresses.addSubnet(address, prefix, 'ipv4');
}
privateAddresses.addSubnet('2001::', 23, 'ipv6');
privateAddresses.addSubnet('2001:db8::', 32, 'ipv6');
privateAddresses.addSubnet('2002::', 16, 'ipv6');
privateAddresses.addSubnet('3fff::', 20, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !privateAddresses.check(address, 'ipv4');
  return family === 6 && globalIPv6.check(address, 'ipv6') &&
    !privateAddresses.check(address, 'ipv6');
}

interface Destination {
  address: string;
  family: number;
}

interface PublicResponse {
  url: string;
  status: number;
  body: string;
  location?: string;
}

interface RequestOptions {
  method?: 'GET' | 'HEAD';
  timeoutMs?: number;
  maxBytes?: number;
}

function parsePublicUrl(raw: string): URL {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('External URLs must use HTTP(S) without embedded credentials.');
  }
  return url;
}

function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) onAbort();
  });
}

async function destinationFor(hostname: string, signal: AbortSignal): Promise<Destination> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await abortable(lookup(host, { all: true, verbatim: true }), signal);
  if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error('External URL resolves to an address outside the public Internet.');
  }
  return addresses[0]!;
}

/** CONNECT uses the validated IP while TLS and the HTTP Host retain the site name. */
class PinnedProxyAgent extends HttpsProxyAgent<string> {
  constructor(proxy: string, private readonly address: string, private readonly hostname: string) {
    super(proxy, { rejectUnauthorized: true });
  }

  async connect(
    req: http.ClientRequest, options: Parameters<HttpsProxyAgent<string>['connect']>[1],
  ): Promise<Socket> {
    return options.secureEndpoint
      ? super.connect(req, {
        ...options, host: this.address, servername: this.hostname, rejectUnauthorized: true,
      })
      : super.connect(req, { ...options, host: this.address });
  }
}

async function request(
  url: URL, destination: Destination, options: RequestOptions, signal: AbortSignal,
): Promise<PublicResponse> {
  const pinnedLookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [destination]);
    else callback(null, destination.address, destination.family);
  };
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const proxy = getProxyForUrl(url.href);
  const agent = proxy
    ? new PinnedProxyAgent(proxy, destination.address, hostname)
    : url.protocol === 'https:'
      ? new https.Agent({ lookup: pinnedLookup, rejectUnauthorized: true })
      : new http.Agent({ lookup: pinnedLookup });
  const transport = url.protocol === 'https:' ? https : http;
  try {
    return await new Promise((resolve, reject) => {
      const req = transport.request(url, {
        method: options.method ?? 'GET', agent, signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FinScout/1.0)' },
      }, (response) => {
        const status = response.statusCode ?? 0;
        const metadata = { url: url.href, status, location: response.headers.location };
        response.on('error', reject);
        if (options.method === 'HEAD' || (status >= 300 && status < 400)) {
          response.resume();
          resolve({ ...metadata, body: '' });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > (options.maxBytes ?? 2 * 1024 * 1024)) {
            response.destroy(new Error('External page exceeds the response size limit.'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => resolve({
          ...metadata, body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.on('error', reject);
      req.end();
    });
  } finally {
    agent.destroy();
  }
}

export async function fetchPublicUrl(
  raw: string, options: RequestOptions = {},
): Promise<PublicResponse> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  let url = parsePublicUrl(raw);
  for (let redirects = 0; redirects <= 10; redirects++) {
    signal.throwIfAborted();
    const destination = await destinationFor(url.hostname, signal);
    signal.throwIfAborted();
    const response = await request(url, destination, options, signal);
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.location) {
      return response;
    }
    url = parsePublicUrl(new URL(response.location, url).href);
  }
  throw new Error('External URL exceeded the redirect limit.');
}
