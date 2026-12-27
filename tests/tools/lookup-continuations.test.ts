/** @fileoverview Tool contract tests for snapshot fallback and lookup continuations. */
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPartiesTool } from '@/mcp-server/tools/definitions/get-parties.tool.js';
import { lookupCitationTool } from '@/mcp-server/tools/definitions/lookup-citation.tool.js';
import { lookupCourtsTool } from '@/mcp-server/tools/definitions/lookup-courts.tool.js';
import {
  disposeCourtListenerService,
  initCourtListenerService,
} from '@/services/courtlistener/courtlistener-service.js';

beforeEach(() => {
  initCourtListenerService(
    {
      apiToken: 'fixture',
      mcpServerVersion: 'test',
      rateLimitPerHour: 10000,
      rateLimitPerMinute: 10000,
    },
    createInMemoryStorage(),
  );
});

afterEach(() => {
  disposeCourtListenerService();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('returns snapshot IDs when CourtListener throttles the live page', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ detail: 'Throttled' }, { status: 429, headers: { 'retry-after': '60' } }),
  );
  const result = await runToolContract(lookupCourtsTool, { jurisdiction: 'F' });
  expect(result.structuredContent).toMatchObject({
    all_matching_court_ids: expect.arrayContaining(['scotus']),
    courts: [],
    next_cursor: null,
    live_records: { status: 'unavailable', reason: 'rate_limited', retry_after_seconds: 60 },
  });
  expect(JSON.stringify(result.content)).toContain('rate_limited');
  expect(JSON.stringify(result.content)).toContain('60');
  expect(JSON.stringify(result.structuredContent)).not.toContain('totalCount');
});

it('preserves numeric retry_after_seconds including 0 and HTTP-date headers on 429 and 503 fallbacks (#107)', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-27T12:00:00.000Z') });
  vi.stubGlobal('fetch', async () =>
    Response.json({ detail: 'Unavailable' }, { status: 503, headers: { 'retry-after': '0' } }),
  );
  const zeroPending = runToolContract(lookupCourtsTool, { jurisdiction: 'F' });
  await vi.runAllTimersAsync();
  const zeroResult = await zeroPending;
  expect(zeroResult.structuredContent).toMatchObject({
    live_records: { status: 'unavailable', reason: 'service_unavailable', retry_after_seconds: 0 },
  });
  expect(JSON.stringify(zeroResult.content)).toContain('Retry after 0 seconds.');

  const futureDate = new Date('2026-12-27T12:02:00.000Z').toUTCString();
  vi.stubGlobal('fetch', async () =>
    Response.json({ detail: 'Throttled' }, { status: 429, headers: { 'retry-after': futureDate } }),
  );
  const dateResult = await runToolContract(lookupCourtsTool, { jurisdiction: 'F' });
  expect(dateResult.structuredContent).toMatchObject({
    live_records: { status: 'unavailable', reason: 'rate_limited', retry_after_seconds: 120 },
  });
  expect(JSON.stringify(dateResult.content)).toContain('Retry after 120 seconds.');
});

it('returns the snapshot after upstream outage retries are exhausted', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ detail: 'Unavailable' }, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const pending = runToolContract(lookupCourtsTool, { jurisdiction: 'F' });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(fetch.mock.calls.length).toBeGreaterThan(1);
  expect(result.structuredContent).toMatchObject({
    all_matching_court_ids: expect.arrayContaining(['scotus']),
    live_records: { status: 'unavailable', reason: 'service_unavailable' },
  });
  expect(JSON.stringify(result.content)).toContain('service_unavailable');
});

it('keeps an invalid live page as an error instead of falling back to the snapshot', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ detail: 'Invalid page' }, { status: 404 }));
  const result = await runToolContract(lookupCourtsTool, { page: 999 });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
  expect(JSON.stringify(result.content)).toContain('not_found');
});

it('distinguishes a fetched empty court page from skipped or unavailable records', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ count: 0, next: null, results: [] }));
  const result = await runToolContract(lookupCourtsTool, { jurisdiction: 'F' });
  expect(result.structuredContent).toMatchObject({
    courts: [],
    next_cursor: null,
    live_records: { status: 'fetched' },
  });
  expect(JSON.stringify(result.content)).toContain('No courts matched the filters.');
});

it('skips the live call for snapshot-only lookups without reporting exhaustion', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ count: 0, next: null, results: [] }));
  vi.stubGlobal('fetch', fetch);
  const result = await runToolContract(lookupCourtsTool, { records: false, status: 'any' });
  expect(fetch).not.toHaveBeenCalled();
  expect(result.structuredContent).toMatchObject({
    all_matching_court_ids_complete: false,
    live_records: { status: 'skipped' },
    courts: [],
    next_cursor: null,
  });
  expect(JSON.stringify(result.content)).toContain('skipped');
});

it('spends at most twenty distinct docket lookups when the requested budget is higher', async () => {
  const dockets: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/citation-lookup/')) {
      return Response.json([
        {
          citation: '410 U.S. 113',
          status: 300,
          normalized_citations: ['410 U.S. 113'],
          clusters: Array.from({ length: 21 }, (_, index) => ({
            id: index + 1,
            docket_id: index + 1,
          })),
        },
      ]);
    }
    dockets.push(path);
    return Response.json({ court_id: 'scotus' });
  });
  const result = await runToolContract(lookupCitationTool, {
    citation: '410 U.S. 113',
    max_court_lookups: 21,
  });
  expect(dockets).toHaveLength(20);
  expect(new Set(dockets).size).toBe(20);
  expect(result.structuredContent).toMatchObject({
    matches: [
      {
        clusters: expect.arrayContaining([
          expect.objectContaining({
            cluster_id: 21,
            docket_id: 21,
            court: null,
            court_id: null,
            court_resolution: 'over_budget',
          }),
        ]),
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('over_budget');
});

function rosterResolution(output: unknown) {
  const { attorney_resolution } = getPartiesTool.output.parse(output);
  expect.assert(attorney_resolution);
  return attorney_resolution;
}

function stubRoster(ids = [1, 6], count = 6, partyId = 1) {
  const urls: URL[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const request = new URL(url);
    urls.push(request);
    if (request.pathname.endsWith('/parties/')) {
      return Response.json({
        count: 1,
        next: null,
        results: [
          {
            id: partyId,
            name: 'Party',
            party_types: [],
            attorneys: ids.map((id) => ({ attorney_id: id, docket_id: 25 })),
          },
        ],
      });
    }
    const cursor = request.searchParams.get('cursor');
    const id = cursor === 'cD0xMDA=' ? 6 : Number(cursor ?? '1');
    return Response.json({
      count,
      next:
        id < count ? `https://www.courtlistener.com/api/rest/v4/attorneys/?cursor=${id + 1}` : null,
      results: [{ id, name: `Counsel ${id}`, contact_raw: `Contact ${id}` }],
    });
  });
  return urls;
}

it('passes a padded legacy cursor unchanged and stops when all references match', async () => {
  const urls = stubRoster([6], 15);
  const result = await runToolContract(getPartiesTool, {
    docket_id: 25,
    attorney_cursor: 'cD0xMDA=',
  });
  expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'cD0xMDA=']);
  expect(result.structuredContent).toMatchObject({
    attorney_resolution: { status: 'resolved', incomplete_history: true, next_cursor: null },
  });
  expect(JSON.stringify(result.content)).not.toContain('Pass attorney_cursor');
});

it('keeps raw cursor history inconclusive even after several roster pages', async () => {
  const urls = stubRoster([3, 7, 16], 15);
  const result = await runToolContract(getPartiesTool, { docket_id: 25, attorney_cursor: '12' });
  expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, '12', '13', '14', '15']);
  expect(result.structuredContent).toMatchObject({
    attorney_resolution: { status: 'exhausted', unresolved_ids: [3, 7, 16], next_cursor: null },
  });
  expect(JSON.stringify(result.content)).not.toContain('not_found');
});

it('stops at page seven once both references have been found', async () => {
  const urls = stubRoster([3, 7], 15);
  const input = { docket_id: 25, cursor: 'parties' };
  const first = await runToolContract(getPartiesTool, input);
  const token = rosterResolution(first.structuredContent).next_cursor;
  expect.assert(token);
  expect(first.structuredContent).toMatchObject({ attorney_resolution: { unresolved_ids: [7] } });
  expect(JSON.stringify(first.content)).toContain(`attorney_cursor=${token}`);
  const last = await runToolContract(getPartiesTool, { ...input, attorney_cursor: token });
  expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([
    'parties',
    null,
    '2',
    '3',
    '4',
    '5',
    'parties',
    '6',
    '7',
  ]);
  expect(last.structuredContent).toMatchObject({
    attorney_resolution: {
      status: 'resolved',
      unresolved_ids: [],
      next_cursor: null,
      continued: true,
    },
    parties: [
      {
        attorneys: [
          { resolution: 'not_fetched' },
          { resolution: 'resolved', name: 'Counsel 7', contact_raw: 'Contact 7' },
        ],
      },
    ],
  });
  const text = JSON.stringify(last.content);
  expect(text).toContain('resolved; unresolved IDs: none; roster cursor: none');
  expect(text).not.toContain('Pass attorney_cursor');
});

it('caps the first attorney roster window at five pages', async () => {
  const urls = stubRoster();
  const result = await runToolContract(getPartiesTool, { docket_id: 25, cursor: 'party-window' });
  expect(urls).toHaveLength(6);
  expect(result.structuredContent).toMatchObject({
    attorney_resolution: { status: 'capped', unresolved_ids: [6], next_cursor: expect.any(String) },
  });
  const token = rosterResolution(result.structuredContent).next_cursor;
  expect.assert(token);
  const last = await runToolContract(getPartiesTool, {
    docket_id: 25,
    cursor: 'party-window',
    attorney_cursor: token,
  });
  expect(urls.slice(6).map((url) => url.searchParams.get('cursor'))).toEqual(['party-window', '6']);
  expect(last.structuredContent).toMatchObject({
    attorney_resolution: { status: 'resolved', next_cursor: null },
  });
});

it.each([true, false])(
  'distinguishes misses after three windows with legacy start %s',
  async (legacy) => {
    const urls = stubRoster([3, 7, 16], 15);
    let token: string | null | undefined = legacy ? '2' : undefined;
    for (const outstanding of [[7, 16], [16], [16]]) {
      const result = await runToolContract(getPartiesTool, {
        docket_id: 25,
        attorney_cursor: token ?? undefined,
      });
      const resolution = rosterResolution(result.structuredContent);
      expect(resolution.unresolved_ids).toEqual(outstanding);
      expect(resolution.incomplete_history).toBe(legacy ? true : undefined);
      const text = JSON.stringify(result.content);
      expect(text.includes('Incomplete history')).toBe(legacy);
      token = resolution.next_cursor;
      if (!token) {
        expect(resolution.status).toBe('exhausted');
        expect(result.structuredContent).toMatchObject({
          parties: [
            {
              attorneys: [
                { resolution: 'not_fetched' },
                { resolution: 'not_fetched' },
                { resolution: legacy ? 'not_fetched' : 'not_found' },
              ],
            },
          ],
        });
        expect(text.includes('not_found')).toBe(!legacy);
      }
    }
    expect(token).toBeNull();
    expect(urls).toHaveLength(legacy ? 17 : 18);
  },
);

it.each(['docket', 'cursor', 'party', 'attorney', 'tampered', 'malformed'])(
  'rejects stale or invalid roster tokens (%s)',
  async (change) => {
    stubRoster();
    const first = await runToolContract(getPartiesTool, { docket_id: 25 });
    const token = rosterResolution(first.structuredContent).next_cursor;
    expect.assert(token);
    const urls = stubRoster(
      change === 'attorney' ? [1, 6, 7] : [1, 6],
      6,
      change === 'party' ? 2 : 1,
    );
    const result = await runToolContract(getPartiesTool, {
      docket_id: change === 'docket' ? 26 : 25,
      cursor: change === 'cursor' ? 'different' : undefined,
      attorney_cursor:
        change === 'tampered' ? `${token}x` : change === 'malformed' ? 'ar1.invalid' : token,
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_attorney_cursor' } },
    });
    for (const surface of [result.structuredContent, result.content])
      expect(JSON.stringify(surface)).toContain('Omit attorney_cursor');
    expect(urls.filter((url) => url.pathname.endsWith('/attorneys/'))).toHaveLength(0);
  },
);

it('resumes the roster independently of the parties cursor', async () => {
  const urls = stubRoster();
  const result = await runToolContract(getPartiesTool, {
    docket_id: 25,
    cursor: 'party-window',
    attorney_cursor: '6',
  });
  expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual(['party-window', '6']);
  expect(result.structuredContent).toMatchObject({
    attorney_resolution: {
      status: 'exhausted',
      unresolved_ids: [1],
      next_cursor: null,
      continued: true,
    },
    parties: [
      {
        attorneys: [
          { attorney_id: 1, resolution: 'not_fetched' },
          { attorney_id: 6, resolution: 'resolved', name: 'Counsel 6', contact_raw: 'Contact 6' },
        ],
      },
    ],
  });
  expect(JSON.stringify(result.content)).toContain('Counsel 6');
  expect(JSON.stringify(result.content)).toContain('continued');
});
