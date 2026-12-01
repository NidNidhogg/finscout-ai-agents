import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { getProxyForUrl } from 'proxy-from-env';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ConcreteXApiClient } from '../enrichment/x-signal/ConcreteXApiClient';
import type { Tweet } from '../enrichment/x-signal/XSignalSource';
import { resolveCanonicalUrl } from '../utils/urlUtils';
import { openReviewDatabase } from '../review-queue/database';
import type { EnrichedProfile } from '../schema/enrichedProfile';
import { main } from './fetch-funding';

jest.mock('../utils/urlUtils', () => ({ resolveCanonicalUrl: jest.fn() }));
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('proxy-from-env', () => ({ getProxyForUrl: jest.fn() }));
const mockLookup = lookup as unknown as jest.MockedFunction<
  (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>
>;

let directory: string;
let filename: string;
let previousToken: string | undefined;
let announcements: Tweet[];

function tweet(id: string, target: string): Tweet {
  return {
    id, text: "We're excited investing in @" + target + ' for a $5M seed round in DeFi.',
    authorHandle: '@dragonfly_xyz', authorProfileUrl: 'https://dragonfly.xyz',
    postedAt: '2026-12-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'finscout-funding-'));
  filename = path.join(directory, 'fresh', 'queue.db');
  previousToken = process.env.X_BEARER_TOKEN;
  process.env.X_BEARER_TOKEN = 'fixture-token';
  announcements = [];
  jest.spyOn(ConcreteXApiClient.prototype, 'searchRecentTweets').mockImplementation(async () => announcements);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.mocked(resolveCanonicalUrl).mockImplementation(async (url) => url);
  mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  jest.mocked(getProxyForUrl).mockReturnValue('');
});
afterEach(() => {
  if (previousToken === undefined) delete process.env.X_BEARER_TOKEN;
  else process.env.X_BEARER_TOKEN = previousToken;
  jest.restoreAllMocks();
  jest.clearAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function profiles(): EnrichedProfile[] {
  const db = openReviewDatabase(filename);
  try {
    return db.prepare<[], { profile_json: string }>('SELECT profile_json FROM queue_items ORDER BY rowid')
      .all().map((row) => JSON.parse(row.profile_json) as EnrichedProfile);
  } finally { db.close(); }
}

function mockPages(pages: Array<{ status: number; location?: string; body?: string }>) {
  return jest.spyOn(https, 'request').mockImplementation(((
    _url: URL, _options: http.RequestOptions, callback: (response: http.IncomingMessage) => void,
  ) => {
    const req = new EventEmitter() as http.ClientRequest;
    req.end = (() => {
      queueMicrotask(() => {
        const page = pages.shift()!;
        const response = Object.assign(new PassThrough(), {
          statusCode: page.status, headers: { location: page.location },
        });
        callback(response as unknown as http.IncomingMessage);
        response.end(page.body);
      });
      return req;
    }) as http.ClientRequest['end'];
    return req;
  }) as unknown as typeof https.request);
}

test('normal ingestion creates a fresh queue, separates two fund investments, and deduplicates reruns', async () => {
  announcements = [tweet('alpha-round', 'Alpha'), tweet('beta-round', 'Beta')];
  announcements[0].mentionedUsers = [{ handle: '@Alpha', profileUrl: 'https://alpha.example' }];
  announcements[1].mentionedUsers = [{ handle: '@Beta', profileUrl: 'https://beta.example' }];
  announcements.push(announcements[0]);
  await main(filename);
  await main(filename);
  const result = profiles();
  expect(result).toHaveLength(2);
  expect(result.map((profile) => profile.company)).toEqual([
    { name: 'Alpha', normalizedName: 'alpha', websiteUrl: 'https://alpha.example', xHandle: '@Alpha' },
    { name: 'Beta', normalizedName: 'beta', websiteUrl: 'https://beta.example', xHandle: '@Beta' },
  ]);
  expect(result.every((profile) => profile.rawContent.sourceTweets?.[0].authorHandle === '@dragonfly_xyz'))
    .toBe(true);
  expect(resolveCanonicalUrl).not.toHaveBeenCalledWith('https://dragonfly.xyz');
});

test('preserves company-only evidence when the fund website is the only available URL', async () => {
  announcements = [{
    ...tweet('unresolved-round', 'Missing'),
    text: 'Investing in Missing Labs for a $5M seed round in DeFi. https://dragonfly.xyz/portfolio',
  }];
  await main(filename);
  await main(filename);
  const result = profiles();
  expect(result).toHaveLength(1);
  expect(result[0].company).toEqual({ name: 'Missing Labs', normalizedName: 'missing-labs' });
  expect(result[0].funding.claimed.rawText).toContain('@dragonfly_xyz reported Missing Labs');
  expect(resolveCanonicalUrl).not.toHaveBeenCalled();
});

test('links a reporter target handle to its profile instead of the reporter website', async () => {
  announcements = [{
    id: 'news', text: '@Gamma raises $5M for its DeFi protocol, led by dragonfly.',
    authorHandle: '@NewsDesk', authorProfileUrl: 'https://news.example',
    mentionedUsers: [{ handle: '@Gamma', profileUrl: 'https://gamma.example' }],
    postedAt: '2026-12-01T00:00:00.000Z',
  }];
  await main(filename);
  expect(profiles()[0].company).toEqual({
    name: 'Gamma', normalizedName: 'gamma', xHandle: '@Gamma', websiteUrl: 'https://gamma.example',
  });
});

test('keeps a first-party company announcement when its bio mentions a trusted backer', async () => {
  announcements = [{
    id: 'company-round', text: 'We raised $5M seed for our DeFi protocol, led by dragonfly.',
    authorHandle: '@Alpha', authorBio: 'DeFi infrastructure backed by Dragonfly',
    authorProfileUrl: 'https://alpha.example', postedAt: '2026-12-01T00:00:00.000Z',
  }];
  await main(filename);
  expect(profiles()[0].company.xHandle).toBe('@Alpha');
  expect(profiles()[0].company.websiteUrl).toBe('https://alpha.example');
});

test('does not reuse the fund website when it appears on the mentioned profile', async () => {
  announcements = [tweet('shared-site', 'Alpha')];
  announcements[0].mentionedUsers = [{ handle: '@Alpha', profileUrl: 'https://www.dragonfly.xyz/alpha' }];
  await main(filename);
  expect(profiles()[0].company.websiteUrl).toBeUndefined();
  expect(profiles()[0].company.xHandle).toBe('@Alpha');
});

test('keeps the company website empty if its profile URL redirects back to the fund', async () => {
  announcements = [tweet('fund-redirect', 'Alpha')];
  announcements[0].mentionedUsers = [{ handle: '@Alpha', profileUrl: 'https://alpha.example' }];
  jest.mocked(resolveCanonicalUrl).mockResolvedValue('https://dragonfly.xyz/portfolio/alpha');
  await main(filename);
  expect(profiles()[0].company.websiteUrl).toBeUndefined();
});

test('aggregator caller follows a public redirect and resolves its company link', async () => {
  announcements = [{
    id: 'public-page', text: 'We raised $5M seed for our DeFi protocol.',
    authorHandle: '@Alpha', authorProfileUrl: 'https://linktr.ee/alpha',
    postedAt: '2026-12-01T00:00:00.000Z',
  }];
  const request = mockPages([
    { status: 302, location: '/alpha-final' },
    { status: 200, body: '<a href="https://x.com/alpha">X</a><a href="https://alpha.example">Website</a>' },
  ]);
  await main(filename);
  expect(request).toHaveBeenCalledTimes(2);
  expect(profiles()[0].company.websiteUrl).toBe('https://alpha.example');
  expect(resolveCanonicalUrl).toHaveBeenCalledWith('https://alpha.example');
});

test.each(['private DNS', 'private redirect'])('aggregator caller blocks %s through the shared HTTP transport', async (scenario) => {
  announcements = [{
    id: 'first-party', text: 'We raised $5M seed for our DeFi protocol.',
    authorHandle: '@Alpha', authorProfileUrl: 'https://linktr.ee/alpha',
    postedAt: '2026-12-01T00:00:00.000Z',
  }];
  if (scenario === 'private DNS') {
    mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  }
  const request = mockPages([{ status: 302, location: 'http://169.254.169.254/latest/meta-data' }]);
  const internal = jest.spyOn(http, 'request');
  await main(filename);
  expect(profiles()).toEqual([]);
  expect(request).toHaveBeenCalledTimes(scenario === 'private DNS' ? 0 : 1);
  expect(internal).not.toHaveBeenCalled();
});
