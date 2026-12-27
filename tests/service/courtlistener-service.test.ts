/**
 * @fileoverview Tests for the CourtListener service — error classification,
 * pagination cursor extraction, token/secret hygiene, and network-failure paths.
 * All tests mock `withRetry` and `fetchWithTimeout` to avoid network calls and
 * retry delays.
 * @module tests/service/courtlistener-service.test
 */

import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock withRetry to execute the fn directly (no retries, no backoff) and fetchWithTimeout
// to delegate to the mocked global fetch — throwing on non-2xx exactly as the real transport
// does, so the service's classifyFetchError path is the one under test. (A mock that returned
// the raw Response on an error status routed every non-2xx case into the service's manual
// fallback branches, which production never reaches.) The pacer is NOT mocked — it stays in
// the request path; these configs simply set limits high enough that nothing queues.
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
  return {
    ...original,
    // One attempt, unbounded budget — the real signature, so the pacer still receives
    // a signal and a wait cap rather than tripping over an undefined attempt handle.
    withRetry: async (
      fn: (attempt: import('@cyanheads/mcp-ts-core/utils').RetryAttempt) => unknown,
    ) => fn({ signal: new AbortController().signal, remainingMs: Number.POSITIVE_INFINITY }),
    fetchWithTimeout: async (url: string, _timeout: number, _ctx: unknown, opts?: RequestInit) => {
      const response = await fetch(url, opts);
      if (response.ok) return response;
      const body = await response.text().catch(() => '');
      const retryAfterHeader = response.headers.get('retry-after')?.trim();
      let retryAfter: number | undefined;
      if (retryAfterHeader !== undefined && retryAfterHeader !== '') {
        if (/^\d+$/.test(retryAfterHeader)) {
          const parsed = Number(retryAfterHeader);
          if (Number.isSafeInteger(parsed)) retryAfter = parsed;
        } else {
          const dateMs = Date.parse(retryAfterHeader);
          if (Number.isFinite(dateMs))
            retryAfter = Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
        }
      }
      throw new McpError(
        original.httpStatusToErrorCode(response.status) ?? JsonRpcErrorCode.InternalError,
        `Fetch failed for ${url}. Status: ${response.status}`,
        {
          status: response.status,
          statusText: response.statusText,
          body,
          ...(retryAfter !== undefined && { retryAfter }),
          errorSource: 'FetchHttpError',
        },
      );
    },
  };
});

import { getCitationsTool } from '@/mcp-server/tools/definitions/get-citations.tool.js';
import { getDocketTool } from '@/mcp-server/tools/definitions/get-docket.tool.js';
import { getPartiesTool } from '@/mcp-server/tools/definitions/get-parties.tool.js';
import { lookupCourtsTool } from '@/mcp-server/tools/definitions/lookup-courts.tool.js';
import {
  CourtListenerService,
  type CourtListenerServiceConfig,
  disposeCourtListenerService,
  getCourtListenerService,
  initCourtListenerService,
} from '@/services/courtlistener/courtlistener-service.js';

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * Rate limits high enough that the pacer never queues — this suite asserts error
 * classification and response normalization, and pacing has its own suite
 * (`courtlistener-service.pacing.test.ts`).
 */
function makeMockConfig(token = 'secret-token-abc123'): CourtListenerServiceConfig {
  return {
    apiToken: token,
    mcpServerVersion: '0.0.0-test',
    rateLimitPerHour: 100_000,
    rateLimitPerMinute: 10_000,
  };
}

function makeMockStorage() {
  return {} as Parameters<typeof initCourtListenerService>[1];
}

function mockFetchResponse(
  overrides: Partial<{
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    body: string;
  }> = {},
) {
  const {
    status = 200,
    ok = true,
    headers = {},
    body = '{"count":0,"next":null,"previous":null,"results":[]}',
  } = overrides;

  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      status,
      ok,
      // A real Headers instance — header lookup is case-insensitive upstream, and the
      // transport reads `retry-after` lowercase.
      headers: new Headers(headers),
      text: async () => body,
    } as unknown as Response),
  );
}

describe('service correctness contracts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['01', '+1', ' 1 ', '1.0', '1.'])('normalizes citing offset %j', async (cursor) => {
    const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(
          JSON.stringify(
            input.includes('/clusters/')
              ? { id: 100 }
              : input.includes('/opinions/')
                ? {
                    next: null,
                    results: [
                      {
                        id: 1,
                        opinions_cited: ['/opinions/101/', '/opinions/102/', '/opinions/103/'],
                      },
                    ],
                  }
                : { count: 0, next: null, results: [] },
          ),
        );
      }),
    );
    const result = await svc.getCiting(
      { clusterId: 100, cursor, page_size: 1 },
      createMockContext(),
    );
    expect(new URL(urls[2]!).searchParams.get('q')).toBe('id:(102)');
    expect(result.nextCursor).toBe('2');
    expect(result.total).toBe(3);
  });

  it.each(['+0', '-0', '-0.0'])('normalizes signed zero %j', async (cursor) => {
    const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(
          JSON.stringify(
            input.includes('/clusters/')
              ? { id: 100 }
              : input.includes('/opinions/')
                ? { next: null, results: [{ id: 1, opinions_cited: ['/opinions/101/'] }] }
                : { count: 0, next: null, results: [] },
          ),
        );
      }),
    );
    const result = await svc.getCiting({ clusterId: 100, cursor }, createMockContext());
    expect(new URL(urls[2]!).searchParams.get('q')).toBe('id:(101)');
    expect(result.nextCursor).toBeNull();
  });

  it('keeps cited_by cursors opaque', async () => {
    const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(
          JSON.stringify(
            input.includes('/clusters/')
              ? { id: 100 }
              : input.includes('/opinions/')
                ? { next: null, results: [{ id: 1 }] }
                : { count: 0, next: null, results: [] },
          ),
        );
      }),
    );
    await svc.getCitedBy({ clusterId: 100, cursor: 'opaque/+token==' }, createMockContext());
    expect(new URL(urls[2]!).searchParams.get('cursor')).toBe('opaque/+token==');
  });

  it('carries invalid_cursor recovery through both error surfaces', async () => {
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    mockFetchResponse();
    const result = await runToolContract(getCitationsTool, {
      cluster_id: 100,
      direction: 'citing',
      cursor: '1e0',
    });
    const hint = getCitationsTool.errors!.find(
      (error) => error.reason === 'invalid_cursor',
    )!.recovery;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'invalid_cursor', recovery: { hint } } },
    });
    expect(JSON.stringify(result.content)).toContain(hint);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'In-chambers',
    'Relating-to',
    'Published',
    'Unpublished',
    'Errata',
    'Separate',
    'Unknown',
  ] as const)('sends the exact upstream status key for %s', async (status) => {
    const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    mockFetchResponse();
    await svc.searchOpinions({ q: 'test', status }, createMockContext());
    const params = new URL(vi.mocked(fetch).mock.calls[0]![0] as string).searchParams;
    expect([...params.entries()].filter(([key]) => key.startsWith('stat_'))).toEqual([
      [`stat_${status}`, 'on'],
    ]);
  });

  it.each([
    ['https://www.courtlistener.com/api/rest/v4/docket-entries/?count=on', '2', 1],
    ['https://www.courtlistener.com/api/rest/v4/docket-entries/?count=on', null, 1],
    [undefined, null, 1],
    [undefined, null, 0],
  ])(
    'keeps unknown docket totals distinct from page length (%s, %s, %s)',
    async (count, next, length) => {
      initCourtListenerService(makeMockConfig(), makeMockStorage());
      const requests: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          requests.push(input);
          return new Response(
            JSON.stringify(
              input.includes('/docket-entries/')
                ? { count, next, results: Array.from({ length }, () => ({ id: 1 })) }
                : { id: 100, case_name: 'Source' },
            ),
          );
        }),
      );
      const ctx = createMockContext({ errors: getDocketTool.errors });
      const result = await getDocketTool.handler(
        getDocketTool.input.parse({ docket_id: 100 }),
        ctx,
      );
      expect(result.total_entries).toBeNull();
      expect(result.entries).toHaveLength(length);
      expect(result.next_cursor).toBe(next);
      expect(() => getDocketTool.output.parse(result)).not.toThrow();
      expect(JSON.stringify(getDocketTool.format!(result))).toContain('Total entries:** unknown');
      expect(requests).toHaveLength(2);
      const contract = await runToolContract(getDocketTool, { docket_id: 100 });
      expect(contract.structuredContent).toMatchObject({ total_entries: null });
      expect(JSON.stringify(contract.content)).toContain('Total entries:** unknown');
    },
  );

  it.each(['', ' ', 'no', '1abc', '-1', '1.5', '1e0', '0x1', '9007199254740992'])(
    'rejects invalid citing cursor %j before any upstream request',
    async (cursor) => {
      const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
      mockFetchResponse();
      await expect(
        svc.getCiting({ clusterId: 100, cursor }, createMockContext()),
      ).rejects.toMatchObject({
        code: -32007,
        data: { reason: 'invalid_cursor' },
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['3', '999999'])(
    'returns an exhausted citing page for offset %s without searching',
    async (cursor) => {
      initCourtListenerService(makeMockConfig(), makeMockStorage());
      const requests: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          requests.push(input);
          const page2 = input.includes('cursor=tail');
          const body = input.includes('/clusters/')
            ? { id: 100, case_name: 'Source' }
            : input.includes('/opinions/')
              ? {
                  next: page2
                    ? null
                    : 'https://www.courtlistener.com/api/rest/v4/opinions/?cursor=tail',
                  results: [
                    {
                      id: page2 ? 2 : 1,
                      opinions_cited: page2
                        ? ['/opinions/103/', '/opinions/101/']
                        : ['/opinions/101/', '/opinions/102/'],
                    },
                  ],
                }
              : { count: 1, next: null, results: [{ cluster_id: 999, caseName: 'Unrelated' }] };
          return new Response(JSON.stringify(body));
        }),
      );
      const ctx = createMockContext({ errors: getCitationsTool.errors });
      const result = await getCitationsTool.handler(
        getCitationsTool.input.parse({ cluster_id: 100, direction: 'citing', cursor }),
        ctx,
      );
      expect(result).toMatchObject({ source_case_name: 'Source', results: [], next_cursor: null });
      expect(getEnrichment(ctx).totalCount).toBe(3);
      expect(JSON.stringify(getCitationsTool.format!(result))).toContain('Source');
      expect(() => getCitationsTool.output.parse(result)).not.toThrow();
      expect(requests).toHaveLength(3);
      expect(requests.some((url) => url.includes('/search/'))).toBe(false);
      const contract = await runToolContract(getCitationsTool, {
        cluster_id: 100,
        direction: 'citing',
        cursor,
      });
      expect(contract.structuredContent).toMatchObject({
        results: [],
        source_case_name: 'Source',
        totalCount: 3,
        next_cursor: null,
      });
      expect(JSON.stringify(contract.content)).toContain('Source');
      expect(JSON.stringify(contract.content)).not.toContain('Unrelated');
    },
  );

  it('walks a capped citing page, a filtered-empty tail, and exhaustion', async () => {
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const searches: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/search/')) searches.push(input);
        return new Response(
          JSON.stringify(
            input.includes('/clusters/')
              ? { id: 100, case_name: 'Source' }
              : input.includes('/opinions/')
                ? {
                    next: null,
                    results: [
                      {
                        id: 1,
                        opinions_cited: Array.from(
                          { length: 21 },
                          (_, i) => `/opinions/${101 + i}/`,
                        ),
                      },
                    ],
                  }
                : { count: 0, next: null, results: [] },
          ),
        );
      }),
    );
    for (const [cursor, next] of [
      [undefined, '20'],
      ['20', null],
      ['21', null],
    ] as const) {
      const contract = await runToolContract(getCitationsTool, {
        cluster_id: 100,
        direction: 'citing',
        court: 'ca9',
        page_size: 20,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(contract.structuredContent).toMatchObject({
        results: [],
        next_cursor: next,
        totalCount: 21,
      });
      expect(JSON.stringify(contract.content)).toContain('Source');
      if (next) expect(JSON.stringify(contract.content)).toContain('more pages remain');
    }
    expect(searches).toHaveLength(2);
    expect(new URL(searches[0]!).searchParams.get('q')?.split(' OR ')).toHaveLength(20);
    expect(new URL(searches[1]!).searchParams.get('q')).toBe('id:(121)');
  });

  it('preserves omitted status and numeric zero entry totals', async () => {
    const svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    mockFetchResponse();
    await svc.searchOpinions({ q: 'test' }, createMockContext());
    const url = new URL(vi.mocked(fetch).mock.calls[0]![0] as string);
    expect([...url.searchParams.keys()].some((key) => key.startsWith('stat_'))).toBe(false);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const body = String(input).includes('/dockets/')
        ? { id: 100 }
        : { count: 0, next: null, results: [] };
      return new Response(JSON.stringify(body));
    });
    const docket = await svc.getDocket(100, 20, 1, createMockContext());
    expect(docket.docket_entries_count).toBe(0);
    expect(docket.docket_entries_next_page).toBeNull();
  });
});

// ── init/accessor ─────────────────────────────────────────────────────────────

describe('initCourtListenerService / getCourtListenerService', () => {
  it('returns the service after initialization', () => {
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    expect(() => getCourtListenerService()).not.toThrow();
    expect(getCourtListenerService()).toBeInstanceOf(CourtListenerService);
  });
});

// ── outbound request headers ─────────────────────────────────────────────────

describe('outbound headers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('derives the User-Agent version from the server config, not a literal (#55)', async () => {
    const svc = new CourtListenerService(
      { ...makeMockConfig('tok'), mcpServerVersion: '9.8.7' },
      makeMockStorage(),
    );
    mockFetchResponse();

    await svc.searchOpinions({ q: 'test' }, createMockContext());

    const init = vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(
      'courtlistener-mcp-server/9.8.7',
    );
  });
});

// ── cursor extraction ────────────────────────────────────────────────────────

describe('cursor extraction from next URL', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts cursor token when next URL contains cursor param', async () => {
    mockFetchResponse({
      body: JSON.stringify({
        count: 100,
        next: 'https://www.courtlistener.com/api/rest/v4/search/?cursor=cD0yMDI',
        previous: null,
        results: [],
      }),
    });
    const result = await svc.searchOpinions({ q: 'test' }, ctx);
    expect(result.nextCursor).toBe('cD0yMDI');
  });

  it('returns null nextCursor when next is null', async () => {
    mockFetchResponse({
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    });
    const result = await svc.searchOpinions({ q: 'test' }, ctx);
    expect(result.nextCursor).toBeNull();
  });

  it('returns null nextCursor when next URL has no cursor param', async () => {
    mockFetchResponse({
      body: JSON.stringify({
        count: 10,
        next: 'https://www.courtlistener.com/api/rest/v4/search/?page=2',
        previous: null,
        results: [],
      }),
    });
    const result = await svc.searchOpinions({ q: 'test' }, ctx);
    expect(result.nextCursor).toBeNull();
  });
});

// ── HTTP error classification ────────────────────────────────────────────────

describe('HTTP error classification', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(
      makeMockConfig('secret-token-should-not-leak'),
      makeMockStorage(),
    );
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws on 429 without Retry-After', async () => {
    mockFetchResponse({ status: 429, ok: false, body: '' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('rate limit'),
    });
  });

  it('includes Retry-After in rate-limit message when header is present', async () => {
    mockFetchResponse({ status: 429, ok: false, headers: { 'Retry-After': '60' }, body: '' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('60'),
    });
  });

  it('throws notFound on 404 response', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ status: 404, ok: false, body: '{}' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  it('surfaces a 503 HTML error page as ServiceUnavailable', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({
      status: 503,
      ok: false,
      body: '<!DOCTYPE html><html><body>Service Unavailable</body></html>',
    });
    // The transport maps the status and throws before the service sees the body, so the
    // classifier passes a 503 through with its status-mapped code.
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 503 },
    });
  });

  it('throws serviceUnavailable when HTML is returned on a 200-OK response', async () => {
    mockFetchResponse({
      status: 200,
      ok: true,
      body: '<!DOCTYPE html><html><body>Maintenance</body></html>',
    });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('HTML'),
    });
  });

  it('throws serviceUnavailable on generic non-200 with JSON body', async () => {
    mockFetchResponse({
      status: 500,
      ok: false,
      body: '{"detail":"Internal Server Error"}',
    });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('500'),
    });
  });

  it('getOpinionCluster throws notFound when cluster id is missing from response', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    // First fetch: cluster; second fetch: opinions page
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        call++;
        const body =
          call === 1
            ? JSON.stringify({ id: null, sub_opinions: [] })
            : JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );
    await expect(svc.getOpinionCluster(99999, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  it('getDocket throws notFound when docket id is missing from response', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getDocket(99999, 20, 1, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  it('getPerson throws notFound when person id is missing from response', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getPerson(99999, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });
});

// ── secret / token hygiene ────────────────────────────────────────────────────

describe('API token hygiene — token must not appear in thrown errors', () => {
  const SECRET_TOKEN = 'super-secret-api-token-abc123xyz';

  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(SECRET_TOKEN), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not expose token in rate-limit error message', async () => {
    mockFetchResponse({ status: 429, ok: false, body: '' });
    try {
      await svc.searchOpinions({ q: 'test' }, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      expect(JSON.stringify(err)).not.toContain(SECRET_TOKEN);
    }
  });

  it('does not expose token in service-unavailable error message', async () => {
    mockFetchResponse({ status: 500, ok: false, body: '{"error":"server error"}' });
    try {
      await svc.searchOpinions({ q: 'test' }, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      expect(JSON.stringify(err)).not.toContain(SECRET_TOKEN);
    }
  });

  it('does not expose token in 404 not-found error', async () => {
    mockFetchResponse({ status: 404, ok: false, body: '{}' });
    try {
      await svc.searchOpinions({ q: 'test' }, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      expect(JSON.stringify(err)).not.toContain(SECRET_TOKEN);
    }
  });
});

// ── citation lookup POST path ────────────────────────────────────────────────

describe('lookupCitation POST path', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Stub the /citation-lookup/ POST with `entries`, and every /dockets/{id}/ GET the
   * court backfill makes with `courtIdByDocket` ('error' makes that docket 404).
   * Returns the docket URLs requested, so a test can assert the backfill's bound.
   */
  function stubCitationLookup(
    entries: unknown[],
    courtIdByDocket: Record<number, string> = {},
  ): string[] {
    const docketUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/dockets/')) {
          docketUrls.push(url);
          const id = Number(url.match(/\/dockets\/(\d+)\//)?.[1]);
          const courtId = courtIdByDocket[id];
          if (courtId === 'error') {
            return {
              status: 404,
              ok: false,
              headers: new Headers(),
              text: async () => '{"detail":"Not found."}',
            };
          }
          return {
            status: 200,
            ok: true,
            headers: new Headers(),
            text: async () =>
              JSON.stringify({ id, court_id: courtId ?? '', docket_number: '', case_name: '' }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: async () => JSON.stringify(entries),
        };
      }),
    );
    return docketUrls;
  }

  it('returns one match per citation with the cluster metadata', async () => {
    stubCitationLookup(
      [
        {
          citation: '410 U.S. 113',
          normalized_citations: ['410 U.S. 113'],
          status: 200,
          error_message: '',
          clusters: [
            {
              id: 108713,
              caseName: 'Roe v. Wade',
              date_filed: '1973-01-22',
              docket_id: 488071,
              citation_count: 5585,
              precedential_status: 'Published',
              judges: 'Blackmun, Burger, Douglas',
              citations: [{ volume: '410', reporter: 'U.S.', page: '113' }],
            },
          ],
        },
      ],
      { 488071: 'scotus' },
    );

    const result = await svc.lookupCitation('410 U.S. 113', 4, ctx);
    expect(result).toHaveLength(1);
    const match = result[0]!;
    expect(match.citation).toBe('410 U.S. 113');
    expect(match.status).toBe(200);
    expect(match.normalized_citation).toBe('410 U.S. 113');

    const cluster = match.clusters[0]!;
    expect(cluster.cluster_id).toBe(108713);
    expect(cluster.case_name).toBe('Roe v. Wade');
    expect(cluster.citations).toEqual(['410 U.S. 113']);
    // Free metadata the previous flat shape discarded.
    expect(cluster.docket_id).toBe(488071);
    expect(cluster.cite_count).toBe(5585);
    expect(cluster.precedential_status).toBe('Published');
    expect(cluster.judges).toBe('Blackmun, Burger, Douglas');
  });

  // #50 — the embedded OpinionClusterSerializer has no `court` field at any nesting level
  // (the court lives on the linked docket), so `cluster.court ?? null` returned null on
  // every successful lookup. docket_id is the only route to a court.
  it('backfills court and court_id from the cluster docket (#50)', async () => {
    const docketUrls = stubCitationLookup(
      [
        {
          citation: '410 U.S. 113',
          normalized_citations: ['410 U.S. 113'],
          status: 200,
          clusters: [{ id: 108713, case_name: 'Roe v. Wade', docket_id: 488071 }],
        },
      ],
      { 488071: 'scotus' },
    );

    const cluster = (await svc.lookupCitation('410 U.S. 113', 4, ctx))[0]!.clusters[0]!;
    expect(cluster.court_id).toBe('scotus');
    expect(cluster.court).toBe('Supreme Court of the United States');
    expect(docketUrls).toHaveLength(1);
  });

  it('leaves court null when the docket backfill fails, without failing the lookup (#50)', async () => {
    stubCitationLookup(
      [
        {
          citation: '410 U.S. 113',
          normalized_citations: ['410 U.S. 113'],
          status: 200,
          clusters: [{ id: 108713, case_name: 'Roe v. Wade', docket_id: 488071 }],
        },
      ],
      { 488071: 'error' },
    );

    const cluster = (await svc.lookupCitation('410 U.S. 113', 4, ctx))[0]!.clusters[0]!;
    // The citation resolved; only the court enrichment did not.
    expect(cluster.cluster_id).toBe(108713);
    expect(cluster.court).toBeNull();
    expect(cluster.court_id).toBeNull();
  });

  it('leaves court null when the cluster carries no docket_id', async () => {
    stubCitationLookup([
      {
        citation: '1 F.3d 1',
        normalized_citations: ['1 F.3d 1'],
        status: 200,
        clusters: [{ id: 627316, case_name: 'Some Case' }],
      },
    ]);

    const cluster = (await svc.lookupCitation('1 F.3d 1', 4, ctx))[0]!.clusters[0]!;
    expect(cluster.docket_id).toBeNull();
    expect(cluster.court).toBeNull();
  });

  // #50 — upstream extracts every citation in the submitted text and returns one entry per
  // citation; the previous read of result[0].clusters[0] discarded all but the first.
  it('returns every extracted citation with its own status (#50)', async () => {
    stubCitationLookup(
      [
        {
          citation: '410 U.S. 113',
          normalized_citations: ['410 U.S. 113'],
          status: 200,
          error_message: '',
          clusters: [{ id: 108713, case_name: 'Roe v. Wade', docket_id: 488071 }],
        },
        {
          citation: '347 U.S. 483',
          normalized_citations: ['347 U.S. 483'],
          status: 200,
          error_message: '',
          clusters: [{ id: 105221, case_name: 'Brown v. Board of Education', docket_id: 1 }],
        },
        {
          citation: '999 F.3d 1',
          normalized_citations: ['999 F.3d 1'],
          status: 404,
          error_message: "Citation not found: '999 F.3d 1'",
          clusters: [],
        },
      ],
      { 488071: 'scotus', 1: 'ca9' },
    );

    const result = await svc.lookupCitation(
      'See 410 U.S. 113 and 347 U.S. 483; also 999 F.3d 1.',
      4,
      ctx,
    );
    expect(result.map((m) => m.citation)).toEqual(['410 U.S. 113', '347 U.S. 483', '999 F.3d 1']);
    expect(result.map((m) => m.status)).toEqual([200, 200, 404]);
    expect(result[1]!.clusters[0]!.court_id).toBe('ca9');
    // A 404 entry is a result, not a thrown error — and it carries upstream's reason.
    expect(result[2]!.clusters).toEqual([]);
    expect(result[2]!.error_message).toBe("Citation not found: '999 F.3d 1'");
  });

  it('returns all candidate clusters for an ambiguous (300) citation (#50)', async () => {
    stubCitationLookup(
      [
        {
          citation: '1 U.S. 1',
          normalized_citations: ['1 U.S. 1'],
          status: 300,
          error_message: '',
          clusters: [
            { id: 1, case_name: 'First Case', docket_id: 11 },
            { id: 2, case_name: 'Second Case', docket_id: 12 },
          ],
        },
      ],
      { 11: 'scotus', 12: 'scotus' },
    );

    const match = (await svc.lookupCitation('1 U.S. 1', 4, ctx))[0]!;
    expect(match.status).toBe(300);
    expect(match.clusters.map((c) => c.cluster_id)).toEqual([1, 2]);
  });

  /** `count` entries, one cluster each, every cluster on its own docket. */
  function manyCitations(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      citation: `${i + 1} F.3d 1`,
      normalized_citations: [`${i + 1} F.3d 1`],
      status: 200,
      clusters: [{ id: 1000 + i, case_name: `Case ${i}`, docket_id: 500 + i }],
    }));
  }

  it('bounds the court backfill and announces the clusters it left unresolved', async () => {
    // Six distinct dockets against a budget of 4 — the surplus keeps a null court rather
    // than spending an unbounded number of requests on one call.
    const courts = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [500 + i, 'ca9']));
    const docketUrls = stubCitationLookup(manyCitations(6), courts);

    const result = await svc.lookupCitation('a passage with six citations', 4, ctx);
    expect(docketUrls).toHaveLength(4);
    expect(result.filter((m) => m.clusters[0]?.court_id === 'ca9')).toHaveLength(4);
    expect(result.filter((m) => m.clusters[0]?.court === null)).toHaveLength(2);
    expect((ctx.log as MockContextLogger).calls).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ dockets: 6, resolved: 4 }),
      }),
    );
  });

  // #66 — the budget was a hardcoded constant. The lookup and the backfill draw on
  // separate upstream budgets, so how many dockets a lookup is worth is the caller's
  // call, not a fixed server-side number.
  it('honors a caller-supplied court-lookup budget (#66)', async () => {
    const courts = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [500 + i, 'ca9']));
    const docketUrls = stubCitationLookup(manyCitations(6), courts);

    const result = await svc.lookupCitation('a passage with six citations', 6, ctx);
    expect(docketUrls).toHaveLength(6);
    expect(result.every((m) => m.clusters[0]?.court_id === 'ca9')).toBe(true);
    expect(result.every((m) => m.clusters[0]?.court_resolution === 'resolved')).toBe(true);
  });

  it('spends no request at all on a budget of zero (#66)', async () => {
    const courts = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [500 + i, 'ca9']));
    const docketUrls = stubCitationLookup(manyCitations(3), courts);

    const result = await svc.lookupCitation('a passage with three citations', 0, ctx);
    expect(docketUrls).toHaveLength(0);
    // The citations still resolved — only the court enrichment was declined.
    expect(result.map((m) => m.clusters[0]?.cluster_id)).toEqual([1000, 1001, 1002]);
    expect(result.every((m) => m.clusters[0]?.court_resolution === 'over_budget')).toBe(true);
  });

  // #66 — court: null had four causes and the payload named none of them, so a caller
  // could not tell "raise the budget" from "this docket has no court to give".
  it('names why each cluster court is missing (#66)', async () => {
    stubCitationLookup(
      [
        {
          citation: '1 F.3d 1',
          normalized_citations: ['1 F.3d 1'],
          status: 200,
          clusters: [
            { id: 1, case_name: 'Resolved', docket_id: 500 },
            { id: 2, case_name: 'Failed', docket_id: 501 },
            { id: 3, case_name: 'No docket' },
            { id: 4, case_name: 'Past the budget', docket_id: 502 },
          ],
        },
      ],
      { 500: 'ca9', 501: 'error' },
    );

    const clusters = (await svc.lookupCitation('1 F.3d 1', 2, ctx))[0]!.clusters;
    expect(clusters.map((c) => c.court_resolution)).toEqual([
      'resolved',
      'lookup_failed',
      'no_docket',
      'over_budget',
    ]);
  });

  // #66 — a Promise.all burst spent the whole budget learning what one 429 already said,
  // and shared the general throttle with the rest of the caller's traffic.
  it('issues the docket fetches one at a time rather than as a burst (#66)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const entries = manyCitations(4);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/dockets/')) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 1));
          inFlight--;
          const id = Number(url.match(/\/dockets\/(\d+)\//)?.[1]);
          return {
            status: 200,
            ok: true,
            headers: new Headers(),
            text: async () =>
              JSON.stringify({ id, court_id: 'ca9', docket_number: '', case_name: '' }),
          };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: async () => JSON.stringify(entries),
        };
      }),
    );

    await svc.lookupCitation('four citations', 4, ctx);
    expect(maxInFlight).toBe(1);
  });

  it('stops the backfill on the first rate limit instead of spending the rest (#66)', async () => {
    const docketUrls: string[] = [];
    const entries = manyCitations(4);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/dockets/')) {
          docketUrls.push(url);
          // The first docket resolves; every one after it is throttled.
          const id = Number(url.match(/\/dockets\/(\d+)\//)?.[1]);
          if (id === 500) {
            return {
              status: 200,
              ok: true,
              headers: new Headers(),
              text: async () =>
                JSON.stringify({ id, court_id: 'ca9', docket_number: '', case_name: '' }),
            };
          }
          return {
            status: 429,
            ok: false,
            headers: new Headers({ 'retry-after': '60' }),
            text: async () => '{"detail":"Request was throttled."}',
          };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: async () => JSON.stringify(entries),
        };
      }),
    );

    const result = await svc.lookupCitation('four citations', 4, ctx);
    // One success plus the single 429 that stopped the walk — not all four.
    expect(docketUrls).toHaveLength(2);
    expect(result.map((m) => m.clusters[0]?.court_resolution)).toEqual([
      'resolved',
      'lookup_failed',
      'over_budget',
      'over_budget',
    ]);
    expect((ctx.log as MockContextLogger).calls).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ resolved: 1 }),
      }),
    );
  });

  it('makes one docket request per distinct docket across all matches', async () => {
    const docketUrls = stubCitationLookup(
      [
        {
          citation: '410 U.S. 113',
          normalized_citations: ['410 U.S. 113'],
          status: 200,
          clusters: [{ id: 108713, docket_id: 488071 }],
        },
        {
          citation: '93 S. Ct. 705',
          normalized_citations: ['93 S. Ct. 705'],
          status: 200,
          clusters: [{ id: 108713, docket_id: 488071 }],
        },
      ],
      { 488071: 'scotus' },
    );

    const result = await svc.lookupCitation('410 U.S. 113, 93 S. Ct. 705', 4, ctx);
    expect(docketUrls).toHaveLength(1);
    expect(result.every((m) => m.clusters[0]?.court_id === 'scotus')).toBe(true);
  });

  it('throws notFound when citation response is empty array', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ body: '[]' });
    await expect(svc.lookupCitation('999 X.Y. 999', 4, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  // Upstream returns [] only when it could not parse a citation out of the text at all.
  // A citation that parses but matches nothing comes back as an entry with status 404 —
  // a result, not a failure, which is what makes mixed multi-citation responses expressible.
  it('returns an unresolved entry rather than throwing when clusters is empty', async () => {
    stubCitationLookup([
      {
        citation: '999 X.Y. 1',
        normalized_citations: [],
        status: 404,
        error_message: "Citation not found: '999 X.Y. 1'",
        clusters: [],
      },
    ]);

    const result = await svc.lookupCitation('999 X.Y. 1', 4, ctx);
    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe(404);
    expect(result[0]!.clusters).toEqual([]);
    expect(result[0]!.normalized_citation).toBeNull();
  });

  it('does not expose token in citation-lookup 429 error', async () => {
    const SECRET = 'my-secret-lookup-token';
    const svc2 = new CourtListenerService(makeMockConfig(SECRET), makeMockStorage());
    mockFetchResponse({ status: 429, ok: false, body: '' });
    try {
      await svc2.lookupCitation('410 U.S. 113', 4, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      expect(JSON.stringify(err)).not.toContain(SECRET);
    }
  });
});

// ── getCiting — empty opinions_cited ────────────────────────────────────────

describe('getCiting with empty opinions_cited', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns empty result when cluster has no cited opinions', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        call++;
        let body: string;
        if (call === 1) {
          // cluster fetch
          body = JSON.stringify({
            id: 100,
            case_name: 'Test',
            case_name_full: '',
            court: 'SCOTUS',
            court_id: 'scotus',
            date_filed: '2020-01-01',
            docket: '/api/rest/v4/dockets/5000/',
            docket_id: 5000,
            docket_number: '20-1',
            judges: '',
            citations: [],
            citation_count: 0,
            precedential_status: 'Published',
            syllabus: '',
            posture: '',
            sub_opinions: [],
          });
        } else {
          // opinions page fetch
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        }
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const result = await svc.getCiting({ clusterId: 100 }, ctx);
    expect(result.total).toBe(0);
    expect(result.results).toHaveLength(0);
    expect(result.nextCursor).toBeNull();
    // source case name is threaded out of the cluster fetch (snake_case from upstream)
    expect(result.sourceCaseName).toBe('Test');
  });
});

// ── rate-limit message content ────────────────────────────────────────────────

describe('rate-limit message content', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rate-limit message names the throttle windows when no Retry-After', async () => {
    mockFetchResponse({ status: 429, ok: false, body: '' });
    try {
      await svc.searchOpinions({ q: 'test' }, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      const msg = (err as Error).message ?? '';
      expect(msg).toContain('per minute, hour, and day');
      // No per-tier request ceiling is asserted — the published figures are unconfirmed,
      // and the actionable wait is the Retry-After the error already carries.
      expect(msg).not.toMatch(/\d+\s*(req)?\/(min|hr|day)/);
    }
  });

  it('rate-limit message includes Retry-After value when header present', async () => {
    mockFetchResponse({ status: 429, ok: false, headers: { 'Retry-After': '120' }, body: '' });
    try {
      await svc.searchOpinions({ q: 'test' }, ctx);
      expect.fail('Should have thrown');
    } catch (err) {
      const msg = (err as Error).message ?? '';
      expect(msg).toContain('120');
    }
  });

  it('forwards the upstream Retry-After onto the error data as a number, not just the message (#52, #107)', async () => {
    mockFetchResponse({ status: 429, ok: false, headers: { 'Retry-After': '47' }, body: '' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Retry-After: 47s'),
      data: { reason: 'rate_limited', retryable: false, retryAfter: 47 },
    });
  });

  it('preserves Retry-After: 0 in error data and message (#107)', async () => {
    mockFetchResponse({ status: 429, ok: false, headers: { 'Retry-After': '0' }, body: '' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Retry-After: 0s'),
      data: { reason: 'rate_limited', retryable: false, retryAfter: 0 },
    });
  });

  it('omits retryAfter when CourtListener sends no Retry-After header (#52)', async () => {
    mockFetchResponse({ status: 429, ok: false, body: '' });
    const err = (await svc.searchOpinions({ q: 'test' }, ctx).catch((e) => e)) as {
      data: Record<string, unknown>;
    };
    expect(err.data.reason).toBe('rate_limited');
    expect(err.data).not.toHaveProperty('retryAfter');
  });
});

// ── error contracts: reason + recovery hints (#15/#16) ───────────────────────

describe('error contracts — reason and recovery hints', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('generic 404 path sets reason: not_found in error data', async () => {
    mockFetchResponse({ status: 404, ok: false, body: '{}' });
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('getOpinionCluster not-found carries a recovery hint', async () => {
    mockFetchResponse({ body: JSON.stringify({ id: null, sub_opinions: [] }) });
    await expect(svc.getOpinionCluster(99999, ctx)).rejects.toMatchObject({
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('courtlistener_search_opinions') },
      },
    });
  });

  it('getDocket not-found carries a recovery hint', async () => {
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getDocket(99999, 20, 1, ctx)).rejects.toMatchObject({
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('courtlistener_search_dockets') },
      },
    });
  });

  it('getPerson not-found carries a recovery hint', async () => {
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getPerson(99999, ctx)).rejects.toMatchObject({
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('courtlistener_search_judges') },
      },
    });
  });
});

// ── getDocketSummary (#9, #18) ───────────────────────────────────────────────

describe('getDocketSummary', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getDocketSummary returns court_id, docket_number, and case_name', async () => {
    mockFetchResponse({
      body: JSON.stringify({
        id: 5000,
        court_id: 'scotus',
        docket_number: '70-18',
        case_name: 'Roe v. Wade',
      }),
    });
    const result = await svc.getDocketSummary(5000, ctx);
    expect(result).toEqual({
      court_id: 'scotus',
      docket_number: '70-18',
      case_name: 'Roe v. Wade',
    });
  });
});

// ── financial disclosures and oral argument detail (#12) ─────────────────────

describe('searchFinancialDisclosures', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns disclosures and a null total when count is a URL string', async () => {
    mockFetchResponse({
      body: JSON.stringify({
        count: 'https://www.courtlistener.com/api/rest/v4/financial-disclosures/?count=on',
        next: null,
        previous: null,
        results: [{ id: 1, person: '/people/3045/', year: 2022, report_type: 2 }],
      }),
    });
    const result = await svc.searchFinancialDisclosures({ person: 3045 }, ctx);
    expect(result.total).toBeNull();
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.id).toBe(1);
  });

  it('reports a numeric total when the API provides one', async () => {
    mockFetchResponse({
      body: JSON.stringify({ count: 5, next: null, previous: null, results: [] }),
    });
    const result = await svc.searchFinancialDisclosures({ person: 3045 }, ctx);
    expect(result.total).toBe(5);
  });
});

describe('getFinancialDisclosure', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A recorded slice of the live /financial-disclosures/34207/ payload (person 3045,
  // 2022). Categories arrive inline as arrays of rows carrying resource_uri,
  // timestamps, and a financial_disclosure back-reference — noise the tool ignores.
  // Kept here so a change to the raw upstream shape surfaces in the service test.
  const RECORDED_34207 = {
    resource_uri: 'https://www.courtlistener.com/api/rest/v4/financial-disclosures/34207/',
    id: 34207,
    person: 'https://www.courtlistener.com/api/rest/v4/people/3045/',
    year: 2022,
    report_type: 2,
    page_count: 12,
    is_amended: false,
    has_been_extracted: true,
    filepath: 'https://storage.courtlistener.com/us/federal/.../3045-disclosure.2022.pdf',
    thumbnail: null,
    sha1: 'abc123',
    gifts: [],
    agreements: [],
    spouse_incomes: [],
    investments: [
      {
        resource_uri: 'https://www.courtlistener.com/api/rest/v4/investments/5385757/',
        id: 5385757,
        date_created: '2023-08-31T08:48:07.096436-07:00',
        page_number: 5,
        description: 'Citibank, N.A. Accounts',
        redacted: false,
        income_during_reporting_period_code: 'A',
        income_during_reporting_period_type: 'Interest',
        gross_value_code: 'N',
        gross_value_method: 'T',
        transaction_during_reporting_period: '',
        transaction_date_raw: '',
        transaction_value_code: '',
        transaction_gain_code: '',
        transaction_partner: '',
        has_inferred_values: false,
        financial_disclosure:
          'https://www.courtlistener.com/api/rest/v4/financial-disclosures/34207/',
      },
    ],
    debts: [
      {
        resource_uri: 'https://www.courtlistener.com/api/rest/v4/debts/53678/',
        id: 53678,
        creditor_name: 'Wells Fargo Bank, NA',
        description: 'Mortgage on Rental Property #1',
        value_code: 'N',
        redacted: false,
      },
    ],
    positions: [
      {
        resource_uri: 'https://www.courtlistener.com/api/rest/v3/disclosure-positions/99105/',
        id: 99105,
        position: 'Governing Director',
        organization_name: 'iCivics',
        redacted: false,
      },
    ],
    reimbursements: [
      {
        resource_uri: 'https://www.courtlistener.com/api/rest/v4/reimbursements/97031/',
        id: 97031,
        source: 'Washington University in St. Louis',
        date_raw: 'April 3-5, 2022',
        location: 'St Louis, MO',
        purpose: 'Meeting with students, meeting with local judges',
        items_paid_or_provided: 'Transportation, Lodging and Meals',
        redacted: false,
      },
    ],
    non_investment_incomes: [
      {
        resource_uri: 'https://www.courtlistener.com/api/rest/v4/non-investment-incomes/42529/',
        id: 42529,
        date_raw: '3/10/2022',
        source_type: 'DHX Media Ltd. (second option fee)',
        income_amount: '$10,116.00',
        redacted: false,
      },
    ],
  };

  it('returns the disclosure with every category inlined in one call (#34)', async () => {
    mockFetchResponse({ body: JSON.stringify(RECORDED_34207) });
    const result = await svc.getFinancialDisclosure(34207, ctx);

    expect(result.id).toBe(34207);
    expect(result.year).toBe(2022);
    // categories are inline arrays — the detail endpoint returns them in one call
    expect(result.investments).toHaveLength(1);
    expect(result.investments[0]!.description).toBe('Citibank, N.A. Accounts');
    expect(result.investments[0]!.gross_value_code).toBe('N');
    expect(result.debts[0]!.value_code).toBe('N');
    expect(result.positions[0]!.organization_name).toBe('iCivics');
    expect(result.non_investment_incomes[0]!.income_amount).toBe('$10,116.00');
  });

  it('throws not_found with a recovery hint when the disclosure id is missing', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getFinancialDisclosure(99999, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('courtlistener_search_financial_disclosures') },
      },
    });
  });

  it('drives the recorded payload through the tool to schema-valid decoded output (#34)', async () => {
    const { getFinancialDisclosureTool } = await import(
      '@/mcp-server/tools/definitions/get-financial-disclosure.tool.js'
    );
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    mockFetchResponse({ body: JSON.stringify(RECORDED_34207) });

    const input = getFinancialDisclosureTool.input.parse({
      disclosure_id: 34207,
      categories: ['investments', 'debts'],
    });
    const result = await getFinancialDisclosureTool.handler(
      input,
      createMockContext({ errors: getFinancialDisclosureTool.errors }),
    );

    // Raw coded columns decode to readable ranges through the real handler.
    expect(() => getFinancialDisclosureTool.output.parse(result)).not.toThrow();
    expect(result.investments?.[0]?.value_range).toBe('$250,001 - $500,000');
    expect(result.investments?.[0]?.income_range).toBe('$1 - $1,000');
    expect(result.debts?.[0]?.value_range).toBe('$250,001 - $500,000');
    expect(result.person_id).toBe(3045);
  });
});

// ── fetchWithTimeout non-2xx interception (production error path) ─────────────
// In production fetchWithTimeout THROWS an McpError on non-2xx (with data.status,
// no data.reason, leaking the URL) before the manual status checks run. These tests
// drive that path by rejecting the underlying fetch, asserting the classifier remaps it.

describe('fetchWithTimeout non-2xx interception', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('remaps a thrown 404 to notFound with reason + recovery and no leaked URL', async () => {
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.NotFound,
            'Fetch failed for https://www.courtlistener.com/api/rest/v4/clusters/999/. Status: 404',
            { status: 404, errorSource: 'FetchHttpError' },
          ),
        ),
    );
    try {
      await svc.getOpinionCluster(999, ctx);
      expect.fail('should have thrown');
    } catch (err) {
      const e = err as { code: number; message: string; data: Record<string, unknown> };
      expect(e.code).toBe(JsonRpcErrorCode.NotFound);
      expect(e.data.reason).toBe('not_found');
      expect((e.data.recovery as { hint: string }).hint).toContain('courtlistener_search_opinions');
      // the upstream URL must not leak through into the remapped message
      expect(e.message).not.toContain('https://');
    }
  });

  it('remaps a thrown 429 to rateLimited with reason', async () => {
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.RateLimited, 'Fetch failed. Status: 429', {
          status: 429,
          errorSource: 'FetchHttpError',
        }),
      ),
    );
    await expect(svc.searchOpinions({ q: 'test' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited' },
    });
  });
});

describe('getOralArgument', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the audio record', async () => {
    mockFetchResponse({
      body: JSON.stringify({
        id: 105162,
        case_name: 'Test Argument',
        duration: 1607,
        stt_transcript: 'transcript text',
        panel: [42],
      }),
    });
    const result = await svc.getOralArgument(105162, ctx);
    expect(result.id).toBe(105162);
    expect(result.stt_transcript).toBe('transcript text');
  });

  it('throws not_found with a recovery hint when the audio id is missing', async () => {
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    mockFetchResponse({ body: JSON.stringify({ id: null }) });
    await expect(svc.getOralArgument(99999, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('courtlistener_search_oral_arguments') },
      },
    });
  });
});

// ── getOpinionCluster sub-opinion pagination (#48) ───────────────────────────
// /clusters/{id}/ serves sub_opinions as URI strings, so the variants come from a
// separate cursor-paginated /opinions/ call. The bug took the first page and dropped the
// rest, shortening the retrievable-variant outline and both citation directions' ID lists
// with nothing on the response to say so.

describe('getOpinionCluster sub-opinion pagination (#48)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Stub a cluster whose /opinions/ list holds `total` variants served `perPage` at a
   * time over a cursor. Every variant cites one distinct opinion, so the cited-ID list
   * behind `citing` grows with the variants reached. Returns the /opinions/ URLs called.
   */
  function stubCluster(total: number, perPage: number): string[] {
    const opinionUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/opinions/')) {
          opinionUrls.push(url);
          const offset = Number(new URL(url).searchParams.get('cursor') ?? 0);
          const rows = Math.max(0, Math.min(perPage, total - offset));
          body = JSON.stringify({
            count: total,
            next:
              offset + perPage < total
                ? `https://www.courtlistener.com/api/rest/v4/opinions/?cursor=${offset + perPage}`
                : null,
            previous: null,
            results: Array.from({ length: rows }, (_, i) => ({
              id: 9_000_000 + offset + i,
              type: '020lead',
              opinions_cited: [
                `https://www.courtlistener.com/api/rest/v4/opinions/${500_000 + offset + i}/`,
              ],
            })),
          });
        } else if (url.includes('/search/')) {
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        } else {
          body = JSON.stringify({ id: 108713, case_name: 'Source Case', sub_opinions: [] });
        }
        return { status: 200, ok: true, headers: new Headers(), text: async () => body };
      }),
    );
    return opinionUrls;
  }

  it('walks the cursor to the end instead of keeping only the first page', async () => {
    const opinionUrls = stubCluster(35, 20);

    const cluster = await svc.getOpinionCluster(108713, ctx);

    expect(cluster.sub_opinions).toHaveLength(35);
    expect(cluster.variants_completion).toEqual({ complete: true, next_cursor: null });
    expect(opinionUrls).toHaveLength(2);
    // The continuation carries the cursor token off the first page's `next`.
    expect(new URL(opinionUrls[0]!).searchParams.get('cursor')).toBeNull();
    expect(new URL(opinionUrls[1]!).searchParams.get('cursor')).toBe('20');
  });

  it('costs a single call for a cluster that fits on one page', async () => {
    const opinionUrls = stubCluster(3, 20);

    const cluster = await svc.getOpinionCluster(108713, ctx);

    expect(cluster.sub_opinions).toHaveLength(3);
    expect(opinionUrls).toHaveLength(1);
  });

  it('warns instead of silently truncating when the page bound is hit', async () => {
    const opinionUrls = stubCluster(400, 20);

    const cluster = await svc.getOpinionCluster(108713, ctx);

    expect(opinionUrls).toHaveLength(5);
    expect(cluster.sub_opinions).toHaveLength(100);
    expect(cluster.variants_completion).toEqual({ complete: false, next_cursor: '100' });
    expect((ctx.log as MockContextLogger).calls).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ clusterId: 108713, fetched: 100 }),
      }),
    );
  });

  it('feeds the citing direction every variant, not just the first page', async () => {
    stubCluster(35, 20);

    const result = await svc.getCiting({ clusterId: 108713, page_size: 100 }, ctx);

    // One distinct cited opinion per variant — capped at 20 before the walk landed.
    expect(result.total).toBe(35);
  });

  it('keeps bounded citing ID slices and filtered-empty continuation after oversized requests', async () => {
    stubCluster(35, 20);
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const first = await runToolContract(getCitationsTool, {
      cluster_id: 108713,
      direction: 'citing',
      page_size: 100,
      court: 'ca9',
    });
    expect(first.structuredContent).toMatchObject({
      results: [],
      next_cursor: '20',
      page_sizing: { requested: 100, bounded: 20, actual: 0 },
    });
    expect(JSON.stringify(first.content)).toContain('more pages remain');
    const last = await runToolContract(getCitationsTool, {
      cluster_id: 108713,
      direction: 'citing',
      page_size: 100,
      cursor: '20',
      court: 'ca9',
    });
    expect(last.structuredContent).toMatchObject({ next_cursor: null });
    const past = await runToolContract(getCitationsTool, {
      cluster_id: 108713,
      direction: 'citing',
      page_size: 100,
      cursor: '100',
    });
    expect(past.structuredContent).toMatchObject({
      results: [],
      next_cursor: null,
      observed_total: 35,
    });
  });
});

// ── getPerson position pagination (#64) ──────────────────────────────────────
// /positions/ is cursor-paginated and ignores page_size (PositionViewSet declares no
// pagination_class, so it inherits VersionBasedPagination's fixed 20-row cursor pages).
// A single fetch dropped every role past the first page and said nothing about it.

describe('getPerson position pagination (#64)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Stub person 1234 whose /positions/ list holds `total` rows served `perPage` at a
   * time over a cursor. Returns the /positions/ URLs called.
   */
  function stubPerson(total: number, perPage: number): string[] {
    const positionUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/positions/')) {
          positionUrls.push(url);
          const offset = Number(new URL(url).searchParams.get('cursor') ?? 0);
          const rows = Math.max(0, Math.min(perPage, total - offset));
          body = JSON.stringify({
            count: total,
            next:
              offset + perPage < total
                ? `https://www.courtlistener.com/api/rest/v4/positions/?cursor=${offset + perPage}`
                : null,
            previous: null,
            results: Array.from({ length: rows }, (_, i) => ({
              position_type: 'jud',
              court: { id: 'ca9', full_name: 'Ninth Circuit', short_name: 'CA9' },
              date_start: `19${String(70 + ((offset + i) % 30)).padStart(2, '0')}-01-01`,
            })),
          });
        } else {
          body = JSON.stringify({ id: 1234, name_first: 'Test', name_last: 'Judge' });
        }
        return { status: 200, ok: true, headers: new Headers(), text: async () => body };
      }),
    );
    return positionUrls;
  }

  it('walks the cursor to the end instead of keeping only the first page', async () => {
    const positionUrls = stubPerson(35, 20);

    const person = await svc.getPerson(1234, ctx);

    expect(person.positions).toHaveLength(35);
    expect(person.positions_truncated).toBe(false);
    expect(positionUrls).toHaveLength(2);
    expect(new URL(positionUrls[0]!).searchParams.get('cursor')).toBeNull();
    expect(new URL(positionUrls[1]!).searchParams.get('cursor')).toBe('20');
  });

  it('costs a single call for a career that fits on one page', async () => {
    const positionUrls = stubPerson(6, 20);

    const person = await svc.getPerson(1234, ctx);

    expect(person.positions).toHaveLength(6);
    expect(person.positions_truncated).toBe(false);
    expect(positionUrls).toHaveLength(1);
  });

  // page_size is a no-op on this endpoint, so asking for one advertises a size upstream
  // will never honor.
  it('does not ask for a page size the endpoint ignores', async () => {
    const positionUrls = stubPerson(6, 20);

    await svc.getPerson(1234, ctx);

    expect(new URL(positionUrls[0]!).searchParams.get('page_size')).toBeNull();
  });

  it('reports truncation on the payload when the page bound is hit', async () => {
    const positionUrls = stubPerson(400, 20);

    const person = await svc.getPerson(1234, ctx);

    expect(positionUrls).toHaveLength(5);
    expect(person.positions).toHaveLength(100);
    // The flag is the caller-visible half — the log line never leaves the server.
    expect(person.positions_truncated).toBe(true);
    expect((ctx.log as MockContextLogger).calls).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ personId: 1234, fetched: 100 }),
      }),
    );
  });
});

// ── getCitedBy queries the cites index by opinion ID (#58) ───────────────────
// `/search/?type=o`'s `cites` field is keyed by opinion ID. Querying it with a cluster ID
// matched only where the two coincide (common in legacy single-opinion imports), and
// returned an empty network — indistinguishable from a genuinely uncited case — otherwise.

describe('getCitedBy queries the cites index by opinion ID (#58)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Stub cluster 8588094 holding the given opinion IDs, served `perPage` at a time —
   * the live case where the cluster ID and its opinion ID diverge. Returns the /search/
   * URLs called, so the built `q` can be asserted.
   */
  function stubCluster(opinionIds: number[], perPage = 20, searchNext: string | null = null) {
    const searchUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/search/')) {
          searchUrls.push(url);
          body = JSON.stringify({
            count: 339,
            next: searchNext,
            previous: null,
            results: [{ cluster_id: 4242, caseName: 'Citing Case', opinions: [] }],
          });
        } else if (url.includes('/opinions/')) {
          const offset = Number(new URL(url).searchParams.get('cursor') ?? 0);
          body = JSON.stringify({
            count: opinionIds.length,
            next:
              offset + perPage < opinionIds.length
                ? `https://www.courtlistener.com/api/rest/v4/opinions/?cursor=${offset + perPage}`
                : null,
            previous: null,
            results: opinionIds
              .slice(offset, offset + perPage)
              .map((id) => ({ id, type: '020lead' })),
          });
        } else {
          body = JSON.stringify({ id: 8588094, case_name: 'Source Case', sub_opinions: [] });
        }
        return { status: 200, ok: true, headers: new Headers(), text: async () => body };
      }),
    );
    return searchUrls;
  }

  it('queries the opinion ID, never the cluster ID', async () => {
    const searchUrls = stubCluster([8562940]);

    const result = await svc.getCitedBy({ clusterId: 8588094 }, ctx);

    const q = new URL(searchUrls[0]!).searchParams.get('q');
    expect(q).toBe('cites:(8562940)');
    expect(q).not.toContain('8588094');
    expect(result.total).toBe(339);
    expect(result.results).toHaveLength(1);
  });

  it('ORs every opinion variant of the cluster into one query', async () => {
    const searchUrls = stubCluster([8562940, 8562941, 8562942]);

    await svc.getCitedBy({ clusterId: 8588094 }, ctx);

    expect(new URL(searchUrls[0]!).searchParams.get('q')).toBe(
      'cites:(8562940) OR cites:(8562941) OR cites:(8562942)',
    );
  });

  it('includes variants past the first page of /opinions/ (#48)', async () => {
    const searchUrls = stubCluster([8562940, 8562941, 8562942], 2);

    await svc.getCitedBy({ clusterId: 8588094 }, ctx);

    // The third variant lives on the second cursor page — dropping it would ship a
    // confidently incomplete citation network.
    expect(new URL(searchUrls[0]!).searchParams.get('q')).toContain('cites:(8562942)');
  });

  it('returns the source case name from the same fetch that resolved the IDs', async () => {
    stubCluster([8562940]);

    const result = await svc.getCitedBy({ clusterId: 8588094 }, ctx);

    // No second /clusters/ call just to name the source — three upstream calls, not four.
    expect(result.sourceCaseName).toBe('Source Case');
    expect(vi.mocked(fetch).mock.calls).toHaveLength(3);
  });

  it('short-circuits without a search when the cluster has no opinion variants', async () => {
    const searchUrls = stubCluster([]);

    const result = await svc.getCitedBy({ clusterId: 8588094 }, ctx);

    expect(searchUrls).toEqual([]);
    expect(result).toMatchObject({ total: 0, results: [], nextCursor: null });
  });

  it('passes filters through and keeps paging on the upstream cursor', async () => {
    const searchUrls = stubCluster(
      [8562940],
      20,
      'https://www.courtlistener.com/api/rest/v4/search/?cursor=cD0yMDI',
    );

    const result = await svc.getCitedBy(
      { clusterId: 8588094, court: 'scotus', filed_after: '2010-01-01', cursor: 'cD0xMDA' },
      ctx,
    );

    const params = new URL(searchUrls[0]!).searchParams;
    expect(params.get('court')).toBe('scotus');
    expect(params.get('filed_after')).toBe('2010-01-01');
    expect(params.get('cursor')).toBe('cD0xMDA');
    // Upstream's own cursor drives the pages, so count, filters, and pages agree.
    expect(result.nextCursor).toBe('cD0yMDI');
  });
});

// ── getCiting cursor pagination (#24) ────────────────────────────────────────
// getCiting holds the full cited-ID list in memory; the cursor is an offset into it.
// The bug ignored the cursor and re-sliced from index 0, returning page 1 forever.

describe('getCiting cursor pagination (#24)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('advances to a different page when the cursor is passed', async () => {
    const searchUrls: string[] = [];
    const citedUris = [101, 102, 103, 104, 105].map(
      (n) => `https://www.courtlistener.com/api/rest/v4/opinions/${n}/`,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/clusters/')) {
          body = JSON.stringify({ id: 100, case_name: 'Source Opinion', sub_opinions: [] });
        } else if (url.includes('/opinions/')) {
          // sub_opinions for the cluster — these carry the opinions_cited URIs.
          body = JSON.stringify({
            count: 1,
            next: null,
            previous: null,
            results: [{ id: 9, opinions_cited: citedUris }],
          });
        } else if (url.includes('/search/')) {
          searchUrls.push(url);
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        } else {
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        }
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const page1 = await svc.getCiting({ clusterId: 100, page_size: 2 }, ctx);
    const page2 = await svc.getCiting({ clusterId: 100, page_size: 2, cursor: '2' }, ctx);

    // Page boundaries advance by page_size (offset 0 → 2 → 4) over 5 cited IDs.
    expect(page1.nextCursor).toBe('2');
    expect(page2.nextCursor).toBe('4');

    // The cursored page queries DIFFERENT cited IDs — not the first page again.
    const q1 = new URL(searchUrls[0]!).searchParams.get('q') ?? '';
    const q2 = new URL(searchUrls[1]!).searchParams.get('q') ?? '';
    expect(q1).toContain('id:(101)');
    expect(q1).toContain('id:(102)');
    expect(q1).not.toContain('id:(103)');
    expect(q2).toContain('id:(103)');
    expect(q2).toContain('id:(104)');
    expect(q2).not.toContain('id:(101)');
  });
});

// ── getCiting filters vs. total and cursor (#56) ─────────────────────────────
// `citing` slices the cited-opinion list client-side and lets upstream apply the filters
// to each page, so `total` counts unfiltered opinions while `results` are filtered
// clusters. The units and the filter status are documented on the tool rather than
// reconciled here; a filter-emptied page keeps its continuation cursor so the remaining
// pages stay reachable.

describe('getCiting filters vs. total and cursor (#56)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the filters upstream while total and cursor track the unfiltered ID list', async () => {
    const searchUrls: string[] = [];
    const citedUris = [101, 102, 103, 104, 105].map(
      (n) => `https://www.courtlistener.com/api/rest/v4/opinions/${n}/`,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/search/')) {
          searchUrls.push(url);
          // The court filter excludes both cited opinions on this page.
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        } else if (url.includes('/opinions/')) {
          body = JSON.stringify({
            count: 1,
            next: null,
            previous: null,
            results: [{ id: 9, opinions_cited: citedUris }],
          });
        } else {
          body = JSON.stringify({ id: 100, case_name: 'Source Opinion', sub_opinions: [] });
        }
        return { status: 200, ok: true, headers: new Headers(), text: async () => body };
      }),
    );

    const page = await svc.getCiting(
      { clusterId: 100, page_size: 2, court: 'scotus', filed_after: '2010-01-01' },
      ctx,
    );

    const params = new URL(searchUrls[0]!).searchParams;
    expect(params.get('court')).toBe('scotus');
    expect(params.get('filed_after')).toBe('2010-01-01');
    // Filtered out on this page, but three cited opinions remain to check.
    expect(page.results).toHaveLength(0);
    expect(page.nextCursor).toBe('2');
    // Counts cited opinions before filtering — the semantics totalCount now states.
    expect(page.total).toBe(5);
  });
});

// ── getDocket entries pagination (#32) ───────────────────────────────────────
// /docket-entries/ is page-paginated: entriesPage must reach the upstream `page` param,
// and a non-null upstream `next` (a ...&page=N URL, not a cursor token) must surface as a
// stringified next-page number on the docket.

describe('getDocket entries pagination (#32)', () => {
  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reuses parsed nested filing text and verifies explicit ownership without more upstream calls', async () => {
    const calls: string[] = [];
    let owner: string | undefined = 'https://www.courtlistener.com/api/rest/v4/dockets/8000/';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return Response.json(
          url.includes('/docket-entries/')
            ? {
                count: 2,
                next: 'https://www.courtlistener.com/api/rest/v4/docket-entries/?page=2',
                results: [
                  {
                    id: 2,
                    docket: owner,
                    recap_documents: [
                      {
                        id: 11,
                        plain_text: 'raw 😀\r\n<&> *source*',
                        is_available: false,
                        absolute_url: '/docket/8000/1/source/',
                      },
                      { id: 12, plain_text: null, is_available: true },
                      { id: 13 },
                    ],
                  },
                ],
              }
            : { id: 8000 },
        );
      }),
    );
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const result = await runToolContract(getDocketTool, {
      docket_id: 8000,
      document_ids: [13, 11, 12],
    });
    expect(result.structuredContent).toMatchObject({
      kind: 'full',
      next_cursor: '2',
      selected_documents: [
        {
          id: 11,
          plain_text: 'raw 😀\r\n<&> *source*',
          text_status: 'available',
          is_available: false,
          source_url: 'https://www.courtlistener.com/docket/8000/1/source/',
        },
        { id: 12, plain_text: null, text_status: 'not_extracted', is_available: true },
        { id: 13, text_status: 'unknown', is_available: null },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(result.content)).toContain('source');
    expect((result.content[0] as { text: string }).text).toContain(
      '[CourtListener source](<https://www.courtlistener.com/docket/8000/1/source/>)',
    );
    for (owner of ['https://www.courtlistener.com/api/rest/v4/dockets/9999/', undefined]) {
      const invalid = await runToolContract(getDocketTool, { docket_id: 8000, document_ids: [11] });
      expect(invalid.structuredContent).toMatchObject({
        error: { data: { reason: 'document_ownership_unverified' } },
      });
    }
    const absent = await runToolContract(getDocketTool, {
      docket_id: 8000,
      entries_page: 4,
      document_ids: [99],
    });
    expect(absent.structuredContent).toMatchObject({
      error: { data: { reason: 'document_not_on_page', entries_page: 4 } },
    });
    expect(calls).toHaveLength(8);
    expect(new URL(calls[7]!).searchParams.get('page')).toBe('4');
  });

  it('propagates selected-mode upstream failures and caller cancellation', async () => {
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    mockFetchResponse({ status: 429, ok: false, headers: { 'retry-after': '60' } });
    const failed = await runToolContract(getDocketTool, { docket_id: 8000, document_ids: [11] });
    expect(failed.structuredContent).toMatchObject({ error: { data: { reason: 'rate_limited' } } });
    expect(JSON.stringify(failed.content)).toContain('Retry-After');
    const controller = new AbortController();
    controller.abort(new DOMException('caller stopped', 'AbortError'));
    const cancelled = await runToolContract(
      getDocketTool,
      { docket_id: 8000, document_ids: [11] },
      { context: { signal: controller.signal } },
    );
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    expect(cancelled.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('threads entriesPage into the upstream page param and surfaces the next page', async () => {
    const entryUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/docket-entries/')) {
          entryUrls.push(url);
          body = JSON.stringify({
            count: 153,
            next: 'https://www.courtlistener.com/api/rest/v4/docket-entries/?docket=5578727&page=3',
            previous: null,
            results: [
              {
                id: 60021,
                entry_number: 21,
                date_filed: '2020-02-01',
                description: 'Order',
                recap_documents: [],
              },
            ],
          });
        } else {
          body = JSON.stringify({ id: 5578727, case_name: 'X', court_id: 'nysd' });
        }
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const docket = await svc.getDocket(5578727, 20, 2, ctx);

    // entriesPage (2) reaches the upstream `page` query param — not hardcoded to page 1.
    const entryUrl = new URL(entryUrls[0]!);
    expect(entryUrl.searchParams.get('page')).toBe('2');
    expect(entryUrl.searchParams.get('docket')).toBe('5578727');
    // A non-null upstream `next` surfaces as the stringified next page number (2 → "3").
    expect(docket.docket_entries_next_page).toBe('3');
    expect(docket.docket_entries_count).toBe(153);
  });

  it('suppresses the advertised cursor at the entries cap', async () => {
    let count: number | string = 2031;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/docket-entries/')
            ? {
                count,
                next: 'https://www.courtlistener.com/api/rest/v4/docket-entries/?page=101',
                results: [{ id: 10, docket: 5578727, recap_documents: [{ id: 20 }] }],
              }
            : { id: 5578727, assigned_to: '/api/rest/v4/people/2766/' },
        ),
      ),
    );
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const listing = await runToolContract(getDocketTool, { docket_id: 5578727, entries_page: 100 });
    expect(listing.structuredContent).toMatchObject({
      next_cursor: null,
      entries_overflow: { remaining_entries: 31 },
      assigned_to: null,
      assigned_to_id: 2766,
      referred_to_id: null,
    });
    expect(JSON.stringify(listing.content)).toContain('Entries remaining past page 100:** 31');
    expect(JSON.stringify(listing.content)).toContain('Assigned judge person ID:** 2766');
    count = '/api/rest/v4/docket-entries/?count=on';
    const selected = await runToolContract(getDocketTool, {
      docket_id: 5578727,
      entries_page: 100,
      document_ids: [20],
    });
    expect(selected.structuredContent).toMatchObject({
      next_cursor: null,
      entries_overflow: { remaining_entries: null },
    });
    expect(selected.content[0]).toMatchObject({
      text: expect.stringContaining('/entries\\_overflow/remaining\\_entries:** null'),
    });
  });

  it('distinguishes an invalid entries page from a missing docket', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/docket-entries/')) {
          return Response.json({ detail: 'Invalid page.' }, { status: 404 });
        }
        if (url.includes('/dockets/999999999/')) {
          return Response.json({ detail: 'Not found.' }, { status: 404 });
        }
        return Response.json({ id: 5578727 });
      }),
    );
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const range = await runToolContract(getDocketTool, { docket_id: 5578727, entries_page: 12 });
    expect(range.structuredContent).toMatchObject({
      error: { data: { reason: 'entries_page_out_of_range' } },
    });
    expect(JSON.stringify(range.content)).toContain('next_cursor');
    const missing = await runToolContract(getDocketTool, {
      docket_id: 999999999,
      entries_page: 12,
    });
    expect(missing.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
  });

  it('passes inclusive bounds and descending date order to an empty entries page', async () => {
    const fetch = vi.fn(async (url: string) =>
      Response.json(
        url.includes('/docket-entries/') ? { count: 0, next: null, results: [] } : { id: 5578727 },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const args = {
      docket_id: 5578727,
      entries_filed_from: '2026-01-01',
      entries_filed_to: '2026-01-31',
      entries_order: 'newest_first' as const,
    };
    const result = await runToolContract(getDocketTool, args);
    expect(result.structuredContent).toMatchObject({
      total_entries: 0,
      next_cursor: null,
      entries: [],
    });
    const params = new URL(fetch.mock.calls[1]![0]).searchParams;
    expect(params.get('date_filed__gte')).toBe('2026-01-01');
    expect(params.get('date_filed__lte')).toBe('2026-01-31');
    expect(params.get('order_by')).toBe('-date_filed,-id');
    const invalid = await runToolContract(getDocketTool, {
      ...args,
      entries_filed_to: '2025-12-31',
    });
    expect(invalid.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_entries_date_range' } },
    });
    expect(JSON.stringify(invalid.content)).toContain('on or before');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('surfaces a null next page when upstream reports no more entries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('/docket-entries/')
          ? JSON.stringify({ count: 5, next: null, previous: null, results: [] })
          : JSON.stringify({ id: 5578727, case_name: 'X', court_id: 'nysd' });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );
    const docket = await svc.getDocket(5578727, 20, 1, ctx);
    expect(docket.docket_entries_next_page).toBeNull();
  });
});

// ── getParties: docket scoping, attorney detail, role decoding (#45 #54 #59) ──
// A /parties/ record carries the party's attorney relationships for EVERY docket that
// party has ever appeared on. Batching all of them into /attorneys/?id=… overran the
// origin's URI limit (414) and reported unrelated counsel as attorneys on this docket —
// and `id` is an exact lookup, so the batch resolved detail for only one of them.

describe('getParties attorney scoping, detail, and role decoding (#45 #54 #59)', () => {
  const DOCKET = 4192313;
  const OTHER_DOCKET = 4219807;

  let svc: CourtListenerService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    svc = new CourtListenerService(makeMockConfig(), makeMockStorage());
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Stub /parties/ with the given relationships; records every /attorneys/ URL requested. */
  function stubParties(
    attorneys: Array<{
      attorney_id: number;
      docket_id: number;
      role: number | null;
      date_action: string | null;
    }>,
    details: Array<{ id: number; name: string }> = [],
  ): string[] {
    const attorneyUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/attorneys/')) {
          attorneyUrls.push(url);
          const params = new URL(url).searchParams;
          const expand = (rows: typeof details) =>
            rows.map((d) => ({
              ...d,
              contact_raw: `${d.name} — 865 S Figueroa St`,
              email: '',
              fax: '',
              phone: '',
            }));
          // `id` is an exact lookup upstream: repeated params collapse to the LAST value, so a
          // multi-ID request resolves exactly one record (#59). Modelled here so a return to
          // ID batching fails loudly instead of passing against a forgiving stub.
          const ids = params.getAll('id');
          if (ids.length > 0) {
            const last = Number(ids[ids.length - 1]);
            body = JSON.stringify({
              count: 1,
              next: null,
              previous: null,
              results: expand(details.filter((d) => d.id === last)),
            });
          } else {
            // The docket filter returns the docket's whole roster, cursor-paginated.
            const offset = Number(params.get('cursor') ?? 0);
            const nextOffset = offset + 100;
            body = JSON.stringify({
              count: details.length,
              next:
                nextOffset < details.length
                  ? `https://www.courtlistener.com/api/rest/v4/attorneys/?cursor=${nextOffset}`
                  : null,
              previous: null,
              results: expand(details.slice(offset, nextOffset)),
            });
          }
        } else {
          body = JSON.stringify({
            count: 'https://www.courtlistener.com/api/rest/v4/parties/?count=on',
            next: null,
            previous: null,
            results: [
              {
                id: 2001,
                name: 'Apple Inc.',
                extra_info: '',
                party_types: [
                  {
                    docket: `https://www.courtlistener.com/api/rest/v4/dockets/${DOCKET}/`,
                    name: 'Defendant',
                  },
                  {
                    docket: `https://www.courtlistener.com/api/rest/v4/dockets/${OTHER_DOCKET}/`,
                    name: 'Plaintiff',
                  },
                ],
                attorneys,
              },
            ],
          });
        }
        return { status: 200, ok: true, headers: new Headers(), text: async () => body };
      }),
    );
    return attorneyUrls;
  }

  it('keeps only the relationships belonging to the requested docket', async () => {
    const attorneyUrls = stubParties(
      [
        { attorney_id: 106656, docket_id: DOCKET, role: 2, date_action: null },
        { attorney_id: 999001, docket_id: OTHER_DOCKET, role: 1, date_action: null },
        { attorney_id: 999002, docket_id: 5_000_000, role: 1, date_action: null },
      ],
      [{ id: 106656, name: 'Sidford L Brown' }],
    );

    const result = await svc.getParties(DOCKET, undefined, 10, ctx);

    expect(result.parties[0]?.attorneys.map((a) => a.attorney_id)).toEqual([106656]);
    // Detail is resolved through the docket filter — `id` is an exact lookup upstream, so a
    // repeated-`id` batch silently resolved only the last one (#59).
    const attorneyUrl = new URL(attorneyUrls[0] ?? '');
    expect(attorneyUrl.searchParams.get('docket')).toBe(String(DOCKET));
    expect(attorneyUrl.searchParams.getAll('id')).toEqual([]);
  });

  it('distinguishes resolved empty names from exhausted unresolved IDs', async () => {
    stubParties(
      [
        { attorney_id: 1, docket_id: DOCKET, role: 1, date_action: null },
        { attorney_id: 2, docket_id: DOCKET, role: 1, date_action: null },
      ],
      [{ id: 1, name: '' }],
    );
    const result = await svc.getParties(DOCKET, undefined, 10, ctx);
    expect(result.attorney_resolution).toEqual({
      status: 'exhausted',
      unresolved_ids: [2],
      next_cursor: null,
    });
    expect(result.parties[0]?.attorneys).toMatchObject([
      { name: '', resolution: 'resolved' },
      { name: '', resolution: 'not_found' },
    ]);
  });

  it('reports no unresolved IDs and avoids attorney requests with no relationships', async () => {
    const urls = stubParties([]);
    const result = await svc.getParties(DOCKET, undefined, 10, ctx);
    expect(urls).toEqual([]);
    expect(result.attorney_resolution).toEqual({
      status: 'resolved',
      unresolved_ids: [],
      next_cursor: null,
    });
  });

  it.each([
    { status: 'resolved', ids: [], details: [], unresolved: [], cursor: null },
    {
      status: 'exhausted',
      ids: [1, 2],
      details: [{ id: 1, name: '' }],
      unresolved: [2],
      cursor: null,
    },
    {
      status: 'capped',
      ids: Array.from({ length: 600 }, (_, i) => 300_000 + i),
      details: Array.from({ length: 600 }, (_, i) => ({ id: 300_000 + i, name: `Counsel ${i}` })),
      unresolved: Array.from({ length: 100 }, (_, i) => 300_500 + i),
      cursor: expect.any(String),
    },
  ])(
    'preserves $status attorney resolution through both final surfaces',
    async ({ status, ids, details, unresolved, cursor }) => {
      initCourtListenerService(makeMockConfig(), makeMockStorage());
      const urls = stubParties(
        ids.map((attorney_id) => ({ attorney_id, docket_id: DOCKET, role: 1, date_action: null })),
        details,
      );
      const result = await runToolContract(getPartiesTool, { docket_id: DOCKET });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        attorney_resolution: { status, unresolved_ids: unresolved, next_cursor: cursor },
      });
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text.split('\n')).toContain(
        `**Attorney resolution:** ${status}; unresolved IDs: ${unresolved.join(', ') || 'none'}; roster cursor: ${getPartiesTool.output.parse(result.structuredContent).attorney_resolution?.next_cursor ?? 'none'}.`,
      );
      if (status === 'resolved') expect(urls).toEqual([]);
      if (status === 'exhausted') {
        expect(result.structuredContent).toMatchObject({
          parties: [
            {
              attorneys: [
                { attorney_id: 1, name: '', resolution: 'resolved' },
                { attorney_id: 2, name: '', resolution: 'not_found' },
              ],
            },
          ],
        });
        expect(text).toContain('  Resolution: resolved\n');
        expect(text).toContain('  Resolution: not_found');
      }
    },
  );

  it('resolves a name and contact block for every attorney on the docket (#59)', async () => {
    const attorneyUrls = stubParties(
      [
        { attorney_id: 106656, docket_id: DOCKET, role: 2, date_action: null },
        { attorney_id: 663414, docket_id: DOCKET, role: 1, date_action: null },
        { attorney_id: 106657, docket_id: DOCKET, role: 1, date_action: null },
      ],
      [
        { id: 106656, name: 'Sidford L Brown' },
        { id: 663414, name: 'Bruce R Zisser' },
        { id: 106657, name: 'Lara Sue Garner' },
      ],
    );

    const attorneys =
      (await svc.getParties(DOCKET, undefined, 10, ctx)).parties[0]?.attorneys ?? [];

    expect(attorneys.map((a) => a.name)).toEqual([
      'Sidford L Brown',
      'Bruce R Zisser',
      'Lara Sue Garner',
    ]);
    for (const att of attorneys) expect(att.contact_raw).not.toBe('');
    // One upstream call for the whole roster — no per-attorney fan-out.
    expect(attorneyUrls).toHaveLength(1);
  });

  it('makes no attorney request when the page has no attorneys of record', async () => {
    const attorneyUrls = stubParties([
      { attorney_id: 999001, docket_id: OTHER_DOCKET, role: 1, date_action: null },
    ]);

    const result = await svc.getParties(DOCKET, undefined, 10, ctx);

    expect(result.parties[0]?.attorneys).toEqual([]);
    expect(attorneyUrls).toEqual([]);
  });

  it('decodes role_code to a label and carries the end date of a terminated relationship', async () => {
    stubParties(
      [
        { attorney_id: 106656, docket_id: DOCKET, role: 2, date_action: null },
        { attorney_id: 106657, docket_id: DOCKET, role: 6, date_action: '2013-11-04' },
        { attorney_id: 106658, docket_id: DOCKET, role: 99, date_action: null },
      ],
      [
        { id: 106656, name: 'Sidford L Brown' },
        { id: 106657, name: 'Lara Sue Garner' },
        { id: 106658, name: 'Unlisted Counsel' },
      ],
    );

    const attorneys =
      (await svc.getParties(DOCKET, undefined, 10, ctx)).parties[0]?.attorneys ?? [];

    // 2 is "Lead attorney" — 1 is "Attorney to be noticed", the mapping the docs had backwards.
    expect(attorneys[0]).toMatchObject({ role_code: 2, role: 'Lead attorney', date_action: null });
    expect(attorneys[1]).toMatchObject({ role: 'Terminated', date_action: '2013-11-04' });
    // Codes outside the documented enum pass through as the stringified code.
    expect(attorneys[2]).toMatchObject({ role_code: 99, role: '99' });
  });

  it('walks cursor pages until every attorney on a large roster is resolved', async () => {
    const attorneys = Array.from({ length: 250 }, (_, i) => ({
      attorney_id: 200_000 + i,
      docket_id: DOCKET,
      role: 1,
      date_action: null,
    }));
    const details = attorneys.map((a) => ({
      id: a.attorney_id,
      name: `Counsel ${a.attorney_id}`,
    }));
    const attorneyUrls = stubParties(attorneys, details);

    const resolved = (await svc.getParties(DOCKET, undefined, 10, ctx)).parties[0]?.attorneys ?? [];

    expect(resolved).toHaveLength(250);
    expect(resolved.every((a) => a.name !== '')).toBe(true);
    // 250 rows at 100 per page — three cursor pages, then the walk stops.
    expect(attorneyUrls).toHaveLength(3);
  });

  it('warns instead of silently emitting blank names when the page bound is hit', async () => {
    const attorneys = Array.from({ length: 600 }, (_, i) => ({
      attorney_id: 300_000 + i,
      docket_id: DOCKET,
      role: 1,
      date_action: null,
    }));
    const details = attorneys.map((a) => ({ id: a.attorney_id, name: `Counsel ${a.attorney_id}` }));
    const attorneyUrls = stubParties(attorneys, details);

    const result = await svc.getParties(DOCKET, undefined, 10, ctx);
    const resolved = result.parties[0]?.attorneys ?? [];
    expect(result.attorney_resolution).toEqual({
      status: 'capped',
      unresolved_ids: Array.from({ length: 100 }, (_, i) => 300_500 + i),
      next_cursor: expect.any(String),
    });

    // The walk stops at the bound, so the tail keeps empty names — but it is announced.
    expect(attorneyUrls).toHaveLength(5);
    expect(resolved.filter((a) => a.name === '')).toHaveLength(100);
    expect(resolved.filter((a) => a.resolution === 'not_fetched')).toHaveLength(100);
    const last = await svc.getParties(
      DOCKET,
      undefined,
      10,
      ctx,
      result.attorney_resolution.next_cursor!,
    );
    expect(new URL(attorneyUrls[5]!).searchParams.get('cursor')).toBe('500');
    expect(last.attorney_resolution).toEqual({
      status: 'resolved',
      unresolved_ids: [],
      next_cursor: null,
      continued: true,
    });
    expect((ctx.log as MockContextLogger).calls).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        data: expect.objectContaining({ docketId: DOCKET, unresolved: 100 }),
      }),
    );
  });

  it('reports an absent upstream role code as Unrecorded rather than a fabricated label', async () => {
    stubParties(
      [{ attorney_id: 106656, docket_id: DOCKET, role: null, date_action: null }],
      [{ id: 106656, name: 'Sidford L Brown' }],
    );

    const attorneys =
      (await svc.getParties(DOCKET, undefined, 10, ctx)).parties[0]?.attorneys ?? [];

    // CourtListener's Role.role is nullable; String(null) would have shipped "null" as a label.
    expect(attorneys[0]).toMatchObject({ role_code: null, role: 'Unrecorded' });
  });
});

// ── raw upstream payloads → tool output schema (regression: #22 #23 #26) ──────
// The pre-existing tool tests mock the SERVICE with already-normalized values, so the
// real /parties/ and /docket-entries/ shapes (URL-string counts, string document_number,
// relative filepath_local) were never validated — that gap let these bugs ship. These
// drive the RAW upstream shapes through the real service + tool handler and assert the
// declared output schema parses.

describe('raw upstream payloads validate through the tool output schema', () => {
  beforeEach(() => {
    initCourtListenerService(makeMockConfig(), makeMockStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // `CourtViewSet` pins the plain DRF `PageNumberPagination`, which declares no
  // `page_size_query_param` — /courts/ serves a fixed 20 rows and ignores any size asked for.
  // Sending one advertised a page size upstream never honored.
  it('lookup_courts: sends no page_size, and status:any sends no in_use (#49)', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        urls.push(url);
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          text: async () => '{"count":3359,"next":null,"previous":null,"results":[]}',
        };
      }),
    );

    await lookupCourtsTool.handler(
      lookupCourtsTool.input.parse({ status: 'any' }),
      createMockContext({ errors: lookupCourtsTool.errors }),
    );

    const query = new URL(urls[0] ?? '').searchParams;
    expect(query.get('page_size')).toBeNull();
    expect(query.get('page')).toBe('1');
    // status:'any' omits in_use entirely — the only way upstream returns both benches.
    expect(query.get('in_use')).toBeNull();
  });

  it('get_parties: URL-string count + relative party_types docket → schema-valid output (#22)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('/attorneys/')
          ? JSON.stringify({
              count: 1,
              next: null,
              previous: null,
              results: [
                {
                  id: 7001,
                  name: 'Jane Lawyer',
                  contact_raw: '1 Main St',
                  email: '',
                  fax: '',
                  phone: '',
                },
              ],
            })
          : JSON.stringify({
              // /parties/ count is a URL string unless ?count=on (which drops results).
              count:
                'https://www.courtlistener.com/api/rest/v4/parties/?count=on&docket=5578727&page=1',
              next: null,
              previous: null,
              results: [
                {
                  id: 1001,
                  name: 'Acme Plaintiff',
                  extra_info: '',
                  party_types: [
                    {
                      docket: 'https://www.courtlistener.com/api/rest/v4/dockets/5578727/',
                      name: 'Plaintiff',
                    },
                  ],
                  attorneys: [{ attorney_id: 7001, docket_id: 5578727, role: 1 }],
                },
                {
                  id: 1002,
                  name: 'Beta Defendant',
                  extra_info: '',
                  party_types: [
                    {
                      docket: 'https://www.courtlistener.com/api/rest/v4/dockets/5578727/',
                      name: 'Defendant',
                    },
                  ],
                  attorneys: [],
                },
              ],
            });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const input = getPartiesTool.input.parse({ docket_id: 5578727 });
    const result = await getPartiesTool.handler(
      input,
      createMockContext({ errors: getPartiesTool.errors }),
    );

    // The bug: total_parties (z.number) received a URL string and failed .parse().
    expect(() => getPartiesTool.output.parse(result)).not.toThrow();
    // Single page (next=null, page=1) → total is the exact row count, not the URL string.
    expect(result.total_parties).toBe(2);
    expect(result.next_cursor).toBeNull();
    expect(result.parties).toHaveLength(2);
    // #29 — role resolves from party_types even though pt.docket is a `.../dockets/<id>/` URL
    // (Number(url) is NaN, so the pre-fix find() never matched and role was always null).
    expect(result.parties[0]!.role).toBe('Plaintiff');
    expect(result.parties[1]!.role).toBe('Defendant');
  });

  // #61 — /parties/ is cursor-paginated: `next` carries a `cursor=` token, and upstream
  // emits the count-as-URL form only from that same cursor branch. The old code derived
  // `page + 1` from `next`, which upstream ignores, so page 2 re-served page 1 forever.
  it('get_parties: multi-page → null total and the cursor token from `next` (#22, #61)', async () => {
    const partyUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/attorneys/')) {
          body = JSON.stringify({ count: 0, next: null, previous: null, results: [] });
        } else {
          partyUrls.push(url);
          body = JSON.stringify({
            count: 'https://www.courtlistener.com/api/rest/v4/parties/?count=on',
            next: 'https://www.courtlistener.com/api/rest/v4/parties/?cursor=cD0xMDA%3D&docket=5578727',
            previous: null,
            results: [{ id: 1001, name: 'Acme', extra_info: '', party_types: [], attorneys: [] }],
          });
        }
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const first = await getPartiesTool.handler(
      getPartiesTool.input.parse({ docket_id: 5578727, page_size: 1 }),
      createMockContext({ errors: getPartiesTool.errors }),
    );

    expect(() => getPartiesTool.output.parse(first)).not.toThrow();
    expect(first.total_parties).toBeNull();
    // The opaque token, not '2'.
    expect(first.next_cursor).toBe('cD0xMDA=');
    // First page carried no cursor upstream.
    expect(new URL(partyUrls[0] ?? '').searchParams.get('cursor')).toBeNull();

    // Round-trip: the token reaches /parties/ as `cursor`, and no `page` param is sent.
    await getPartiesTool.handler(
      getPartiesTool.input.parse({
        docket_id: 5578727,
        page_size: 1,
        cursor: first.next_cursor ?? undefined,
      }),
      createMockContext({ errors: getPartiesTool.errors }),
    );
    const followUp = new URL(partyUrls[1] ?? '');
    expect(followUp.searchParams.get('cursor')).toBe('cD0xMDA=');
    expect(followUp.searchParams.get('page')).toBeNull();
  });

  // The count-as-URL fallback keys off "the first page is also the last". With cursors
  // that is `cursor === undefined && next === null`, not `page === 1`.
  it('get_parties: no exact total on a cursor-continued page (#61)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('/attorneys/')
          ? JSON.stringify({ count: 0, next: null, previous: null, results: [] })
          : JSON.stringify({
              count: 'https://www.courtlistener.com/api/rest/v4/parties/?count=on',
              next: null,
              previous: null,
              results: [{ id: 1002, name: 'Beta', extra_info: '', party_types: [], attorneys: [] }],
            });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const result = await getPartiesTool.handler(
      getPartiesTool.input.parse({ docket_id: 5578727, cursor: 'cD0xMDA=' }),
      createMockContext({ errors: getPartiesTool.errors }),
    );

    // Last page, but not the first — the row count is a page tail, not the docket's total,
    // so reporting it as `total_parties` would understate the list.
    expect(result.total_parties).toBeNull();
    expect(result.next_cursor).toBeNull();
  });

  it('get_docket: string document_number + URL-string count + relative filepath_local (#23 #26)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('/docket-entries/')
          ? JSON.stringify({
              // Intermittent URL-string count (when CourtListener's count isn't cached).
              count:
                'https://www.courtlistener.com/api/rest/v4/docket-entries/?count=on&docket=5578727',
              next: null,
              previous: null,
              results: [
                {
                  id: 50001,
                  entry_number: 1,
                  date_filed: '2020-01-02',
                  description: 'Complaint',
                  recap_documents: [
                    {
                      id: 90001,
                      document_number: '1', // string from /docket-entries/
                      attachment_number: null,
                      description: 'Main Document',
                      is_available: true,
                      page_count: 10,
                      // relative RECAP path, not a URL
                      filepath_local:
                        'recap/gov.uscourts.nysd.458699/gov.uscourts.nysd.458699.1.0.pdf',
                    },
                  ],
                },
              ],
            })
          : JSON.stringify({
              id: 5578727,
              case_name: 'United States v. Example',
              case_name_full: '',
              court: 'https://www.courtlistener.com/api/rest/v4/courts/nysd/',
              court_id: 'nysd',
              date_filed: '2020-01-01',
              date_terminated: null,
              docket_number: '1:20-cv-00001',
              pacer_case_id: '458699',
              assigned_to_str: null,
              referred_to_str: null,
              cause: '',
              jury_demand: '',
              jurisdiction_type: 'Federal Question',
            });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const input = getDocketTool.input.parse({ docket_id: 5578727 });
    const result = await getDocketTool.handler(
      input,
      createMockContext({ errors: getDocketTool.errors }),
    );

    // The bug: document_number (z.number) received "1"; total_entries received a URL string.
    expect(() => getDocketTool.output.parse(result)).not.toThrow();
    expect(result.entries![0]!.documents[0]!.document_number).toBe('1');
    // A URL-valued count leaves the total unknown, independently of the returned page (#14).
    expect(result.total_entries).toBeNull();
    // #26 — relative path becomes a directly fetchable storage URL.
    expect(result.entries![0]!.documents[0]!.filepath_local).toBe(
      'https://storage.courtlistener.com/recap/gov.uscourts.nysd.458699/gov.uscourts.nysd.458699.1.0.pdf',
    );
  });

  it('get_docket: numeric count is used directly for total_entries (#23)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        const body = url.includes('/docket-entries/')
          ? JSON.stringify({
              count: 153,
              next: null,
              previous: null,
              results: [
                {
                  id: 50001,
                  entry_number: 1,
                  date_filed: '2020-01-02',
                  description: 'Complaint',
                  recap_documents: [],
                },
              ],
            })
          : JSON.stringify({
              id: 5578727,
              case_name: 'X',
              case_name_full: '',
              court: '',
              court_id: 'nysd',
              date_filed: '2020-01-01',
              date_terminated: null,
              docket_number: '1',
              pacer_case_id: null,
              assigned_to_str: null,
              referred_to_str: null,
              cause: '',
              jury_demand: '',
              jurisdiction_type: '',
            });
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );
    const result = await getDocketTool.handler(
      getDocketTool.input.parse({ docket_id: 5578727 }),
      createMockContext({ errors: getDocketTool.errors }),
    );
    expect(result.total_entries).toBe(153);
  });

  it('get_docket: non-null upstream next surfaces as next_cursor through the tool (#32)', async () => {
    const entryUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        let body: string;
        if (url.includes('/docket-entries/')) {
          entryUrls.push(url);
          body = JSON.stringify({
            count: 153,
            // page-paginated: `next` is a ...&page=N URL, not a cursor token.
            next: 'https://www.courtlistener.com/api/rest/v4/docket-entries/?docket=5578727&page=2',
            previous: null,
            results: [
              {
                id: 50001,
                entry_number: 1,
                date_filed: '2020-01-02',
                description: 'Complaint',
                recap_documents: [],
              },
            ],
          });
        } else {
          body = JSON.stringify({
            id: 5578727,
            case_name: 'United States v. Example',
            case_name_full: '',
            court: '',
            court_id: 'nysd',
            date_filed: '2020-01-01',
            date_terminated: null,
            docket_number: '1:20-cv-00001',
            pacer_case_id: null,
            assigned_to_str: null,
            referred_to_str: null,
            cause: '',
            jury_demand: '',
            jurisdiction_type: '',
          });
        }
        return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
      }),
    );

    const input = getDocketTool.input.parse({ docket_id: 5578727, entries_page: 1 });
    const result = await getDocketTool.handler(
      input,
      createMockContext({ errors: getDocketTool.errors }),
    );

    expect(() => getDocketTool.output.parse(result)).not.toThrow();
    // page 1 requested; upstream reports a next page → next_cursor is the next page number.
    expect(new URL(entryUrls[0]!).searchParams.get('page')).toBe('1');
    expect(result.entries_page).toBe(1);
    expect(result.next_cursor).toBe('2');
  });
});

// ── SCOTUS docket routing & document retrieval (#110) ────────────────────────

describe('getDocket PACER vs SCOTUS routing (#110)', () => {
  afterEach(() => {
    disposeCourtListenerService();
    vi.unstubAllGlobals();
  });

  it('characterizes PACER dockets: queries /docket-entries/ with PACER order_by and never touches SCOTUS endpoints', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        requestedUrls.push(input);
        const url = new URL(input);
        if (url.pathname.endsWith('/dockets/5578727/')) {
          return Response.json({
            id: 5578727,
            court_id: 'cand',
            case_name: 'PACER Example v. Corp.',
            case_name_full: '',
            court: 'https://www.courtlistener.com/api/rest/v4/courts/cand/',
            date_filed: '2024-01-01',
            date_terminated: null,
            docket_number: '3:24-cv-00001',
            pacer_case_id: '458699',
            assigned_to_str: null,
            referred_to_str: null,
            cause: '',
            jury_demand: '',
            jurisdiction_type: '',
          });
        }
        if (url.pathname.endsWith('/docket-entries/')) {
          return Response.json({
            count: 1,
            next: null,
            previous: null,
            results: [
              {
                id: 50001,
                docket: 'https://www.courtlistener.com/api/rest/v4/dockets/5578727/',
                entry_number: 1,
                date_filed: '2024-01-02',
                description: 'Complaint',
                recap_documents: [
                  {
                    id: 90001,
                    document_number: '1',
                    attachment_number: null,
                    description: 'Complaint PDF',
                    is_available: true,
                    page_count: 12,
                    filepath_local: 'recap/gov.uscourts.cand.458699/doc1.pdf',
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected endpoint: ${url.pathname}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const listing = await runToolContract(getDocketTool, {
      docket_id: 5578727,
      entries_filed_from: '2024-01-01',
      entries_filed_to: '2024-12-31',
    });
    expect(listing.isError).not.toBe(true);
    expect(requestedUrls).toHaveLength(2);
    const entryUrl = new URL(requestedUrls[1]!);
    expect(entryUrl.pathname).toMatch(/\/docket-entries\/$/);
    expect(entryUrl.searchParams.get('order_by')).toBe('entry_number');
    expect(entryUrl.searchParams.get('date_filed__gte')).toBe('2024-01-01');
    expect(entryUrl.searchParams.get('date_filed__lte')).toBe('2024-12-31');
    expect(requestedUrls.every((u) => !u.includes('/scotus-'))).toBe(true);
  });

  // Fixtures cloned from live CourtListener v4 captures (#110).
  const scotusDocket66644635 = () =>
    structuredClone({
      resource_uri: 'https://www.courtlistener.com/api/rest/v4/dockets/66644635/',
      id: 66644635,
      court: 'https://www.courtlistener.com/api/rest/v4/courts/scotus/',
      court_id: 'scotus',
      clusters: ['https://www.courtlistener.com/api/rest/v4/clusters/9334770/'],
      audio_files: [],
      assigned_to: null,
      referred_to: null,
      appeal_from_str: 'United States Court of Appeals for the Second Circuit',
      assigned_to_str: '',
      referred_to_str: '',
      date_argued: null,
      date_filed: '2017-08-11',
      date_terminated: null,
      date_last_filing: null,
      case_name:
        'Christopher Stevens v. Rite Aid Corporation, dba Rite Aid Pharmacy, aka Eckerd Corporation, dba Rite Aid',
      case_name_full:
        'Christopher STEVENS v. RITE AID CORPORATION, dba Rite Aid Pharmacy, aka Eckerd Corporation, dba Rite Aid.',
      docket_number: '17-227',
      pacer_case_id: '',
      cause: '',
      nature_of_suit: '',
      jury_demand: '',
      jurisdiction_type: '',
    });

  const scotusEntries66644635 = () =>
    structuredClone({
      count:
        'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/?count=on&docket=66644635',
      next: null,
      previous: null,
      results: [
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/656112/',
          id: 656112,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/66644635/',
          scotus_documents: [],
          entry_number: null,
          description: 'Petition for a writ of certiorari filed. (Response due September 11, 2017)',
          date_filed: '2017-08-09',
          sequence_number: '2017-08-09.001',
        },
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/656114/',
          id: 656114,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/66644635/',
          scotus_documents: [],
          entry_number: null,
          description:
            'Waiver of right of respondents Rite Aid Corporation, et al. to respond filed.',
          date_filed: '2017-08-16',
          sequence_number: '2017-08-16.001',
        },
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/656116/',
          id: 656116,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/66644635/',
          scotus_documents: [],
          entry_number: null,
          description: 'DISTRIBUTED for Conference of 10/13/2017.',
          date_filed: '2017-09-27',
          sequence_number: '2017-09-27.001',
        },
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/656118/',
          id: 656118,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/66644635/',
          scotus_documents: [],
          entry_number: null,
          description: 'Petition DENIED.',
          date_filed: '2017-10-16',
          sequence_number: '2017-10-16.001',
        },
      ],
    });

  const scotusDocket72483612 = () =>
    structuredClone({
      resource_uri: 'https://www.courtlistener.com/api/rest/v4/dockets/72483612/',
      id: 72483612,
      court: 'https://www.courtlistener.com/api/rest/v4/courts/scotus/',
      court_id: 'scotus',
      clusters: ['https://www.courtlistener.com/api/rest/v4/clusters/11178141/'],
      audio_files: [],
      assigned_to: null,
      referred_to: null,
      appeal_from_str: 'United States Court of Appeals for the Federal Circuit',
      assigned_to_str: '',
      referred_to_str: '',
      date_argued: null,
      date_filed: '2025-05-02',
      date_terminated: null,
      date_last_filing: null,
      case_name: 'Purdue Pharma L.P., et al., Petitioners v. Accord Healthcare, Inc.',
      case_name_full: 'Purdue Pharma L.P., Et Al., Petitioners, v. Accord Healthcare, Inc',
      docket_number: '24-1132',
      pacer_case_id: '',
      cause: '',
      nature_of_suit: '',
      jury_demand: '',
      jurisdiction_type: '',
    });

  const scotusEntries72483612Asc = () =>
    structuredClone({
      count: 6,
      next: null,
      previous: null,
      results: [
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879169/',
          id: 879169,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/72483612/',
          scotus_documents: [
            {
              resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292010/',
              id: 292010,
              absolute_url:
                '/docket/72483612/351584/1/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
              is_available: true,
              page_count: 47,
              filepath_local:
                'recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-03-10.351584.1.pdf',
              description: 'Main Document',
              document_number: 351584,
              attachment_number: 1,
            },
            {
              resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292011/',
              id: 292011,
              absolute_url:
                '/docket/72483612/351584/2/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
              is_available: false,
              page_count: null,
              filepath_local: null,
              description: 'Proof of Service',
              document_number: 351584,
              attachment_number: null,
            },
          ],
          entry_number: 351584,
          description:
            'Application (24A879) to extend the time to file a petition for a writ of certiorari from March 30, 2025 to April 30, 2025, submitted to The Chief Justice.',
          date_filed: '2025-03-10',
          sequence_number: '2025-03-10.001',
        },
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879170/',
          id: 879170,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/72483612/',
          scotus_documents: [],
          entry_number: null,
          description:
            'Application (24A879) granted by The Chief Justice extending the time to file until April 30, 2025.',
          date_filed: '2025-03-13',
          sequence_number: '2025-03-13.001',
        },
        {
          resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879174/',
          id: 879174,
          docket: 'https://www.courtlistener.com/api/rest/v4/dockets/72483612/',
          scotus_documents: [
            {
              resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292018/',
              id: 292018,
              absolute_url:
                '/docket/72483612/363400/1/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
              is_available: true,
              page_count: 17,
              filepath_local:
                'recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-06-17.363400.1.pdf',
              description: 'Main Document',
              document_number: 363400,
              attachment_number: 1,
            },
            {
              resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292019/',
              id: 292019,
              absolute_url:
                '/docket/72483612/363400/2/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
              is_available: true,
              page_count: 2,
              filepath_local:
                'recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-06-17.363400.2.pdf',
              description: 'Proof of Service',
              document_number: 363400,
              attachment_number: 2,
            },
          ],
          entry_number: 363400,
          description: 'Reply of petitioners Purdue Pharma L.P., et al. filed.  (Distributed)',
          date_filed: '2025-06-17',
          sequence_number: '2025-06-17.002',
        },
      ],
    });

  const scotusDoc292018LargeText = `No. 24-1132\nIn the Supreme Court of the United States\nREPLY BRIEF FOR PETITIONERS\n${'Objective indicia of non-obviousness under 35 U.S.C. § 103. '.repeat(480)}`;

  const scotusDocument292018 = () =>
    structuredClone({
      resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292018/',
      id: 292018,
      absolute_url:
        '/docket/72483612/363400/1/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
      is_available: true,
      page_count: 17,
      filepath_local:
        'recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-06-17.363400.1.pdf',
      plain_text: scotusDoc292018LargeText,
      description: 'Main Document',
      document_number: 363400,
      attachment_number: 1,
      docket_entry: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879174/',
    });

  const scotusDocument292019 = () =>
    structuredClone({
      resource_uri: 'https://www.courtlistener.com/api/rest/v4/scotus-documents/292019/',
      id: 292019,
      absolute_url:
        '/docket/72483612/363400/2/purdue-pharma-lp-et-al-petitioners-v-accord-healthcare-inc/',
      is_available: true,
      page_count: 2,
      filepath_local:
        'recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-06-17.363400.2.pdf',
      plain_text: 'CERTIFICATE OF SERVICE\nServed June 17, 2025.',
      description: 'Proof of Service',
      document_number: 363400,
      attachment_number: 2,
      docket_entry: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879174/',
    });

  it('routes SCOTUS docket 66644635 to /scotus-docket-entries/ with null entry_number and URL count', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        requestedUrls.push(input);
        const url = new URL(input);
        if (url.pathname.endsWith('/dockets/66644635/')) {
          return Response.json(scotusDocket66644635());
        }
        if (url.pathname.endsWith('/scotus-docket-entries/')) {
          return Response.json(scotusEntries66644635());
        }
        throw new Error(`Unexpected endpoint for SCOTUS docket: ${url.pathname}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const result = await runToolContract(getDocketTool, { docket_id: 66644635 });
    expect(result.isError).not.toBe(true);
    expect(requestedUrls).toHaveLength(2);
    const entryUrl = new URL(requestedUrls[1]!);
    expect(entryUrl.pathname).toMatch(/\/scotus-docket-entries\/$/);
    expect(entryUrl.searchParams.get('docket')).toBe('66644635');
    expect(entryUrl.searchParams.get('page')).toBe('1');
    expect(entryUrl.searchParams.get('order_by')).toBe('id,date_created');
    expect(requestedUrls.every((u) => !u.includes('/docket-entries/'))).toBe(true);

    expect(result.structuredContent).toMatchObject({
      docket_id: 66644635,
      court_id: 'scotus',
      entries_source: 'scotus',
      total_entries: null,
      entries: expect.arrayContaining([
        expect.objectContaining({
          id: 656112,
          entry_number: null,
          documents: [],
        }),
      ]),
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('**Entries source:** scotus');
    expect(text).toContain('**Total entries:** unknown');
    expect(text).toContain('Petition DENIED.');
  });

  it('normalizes SCOTUS docket 72483612 entries, documents, composite ordering, date bounds, and unavailable label', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        requestedUrls.push(input);
        const url = new URL(input);
        if (url.pathname.endsWith('/dockets/72483612/')) {
          return Response.json(scotusDocket72483612());
        }
        if (url.pathname.endsWith('/scotus-docket-entries/')) {
          const payload = scotusEntries72483612Asc();
          if (url.searchParams.get('order_by') === '-id,-date_created') {
            payload.results.reverse();
          }
          return Response.json(payload);
        }
        throw new Error(`Unexpected endpoint: ${url.pathname}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const asc = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_page: 1,
      entries_filed_from: '2025-03-01',
      entries_filed_to: '2025-06-30',
    });
    expect(asc.isError).not.toBe(true);
    const ascUrl = new URL(requestedUrls[1]!);
    expect(ascUrl.searchParams.get('order_by')).toBe('id,date_created');
    expect(ascUrl.searchParams.get('date_filed__gte')).toBe('2025-03-01');
    expect(ascUrl.searchParams.get('date_filed__lte')).toBe('2025-06-30');
    expect(asc.structuredContent).toMatchObject({
      entries_source: 'scotus',
      total_entries: 6,
      entries: [
        {
          id: 879169,
          entry_number: 351584,
          documents: [
            {
              id: 292010,
              uid: 'scotus_292010',
              document_number: '351584',
              attachment_number: 1,
              is_available: true,
              filepath_local:
                'https://storage.courtlistener.com/recap/gov.uscourts.scotus.72483612/gov.uscourts.scotus.72483612.2025-03-10.351584.1.pdf',
            },
            {
              id: 292011,
              uid: 'scotus_292011',
              document_number: '351584',
              attachment_number: null,
              is_available: false,
              filepath_local: null,
            },
          ],
        },
        { id: 879170, entry_number: null, documents: [] },
        { id: 879174, entry_number: 363400 },
      ],
    });
    const ascText = (asc.content[0] as { text: string }).text;
    expect(ascText).toContain('scotus_292010');
    expect(ascText).toContain('[unavailable]');
    expect(ascText).not.toContain('[requires PACER]');

    const newest = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_order: 'newest_first',
    });
    expect(newest.isError).not.toBe(true);
    const newestUrl = new URL(requestedUrls[3]!);
    expect(newestUrl.searchParams.get('order_by')).toBe('-id,-date_created');
    const newestParsed = getDocketTool.output.parse(newest.structuredContent);
    expect(newestParsed.entries?.[0]?.id).toBe(879174);
  });

  it('handles empty SCOTUS entries pages and page-100 cap overflow', async () => {
    let entriesPayload: Record<string, unknown> = { count: 0, next: null, results: [] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/dockets/72483612/')) {
          return Response.json(scotusDocket72483612());
        }
        if (url.pathname.endsWith('/scotus-docket-entries/')) {
          return Response.json(entriesPayload);
        }
        throw new Error(`Unexpected endpoint: ${url.pathname}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const empty = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_filed_from: '2026-01-01',
      entries_filed_to: '2026-01-02',
    });
    expect(empty.isError).not.toBe(true);
    expect(empty.structuredContent).toMatchObject({
      entries_source: 'scotus',
      total_entries: 0,
      next_cursor: null,
      entries: [],
    });

    // Page 100 cap with numeric count suppresses next_cursor and reports exact remaining entries.
    entriesPayload = {
      count: 2045,
      next: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/?docket=72483612&page=101',
      results: [scotusEntries72483612Asc().results[0]],
    };
    const cappedNumeric = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_page: 100,
    });
    expect(cappedNumeric.structuredContent).toMatchObject({
      entries_source: 'scotus',
      next_cursor: null,
      entries_overflow: { remaining_entries: 45 },
    });

    // Page 100 cap with URL count keeps remaining_entries null (never guesses).
    entriesPayload = {
      count:
        'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/?count=on&docket=72483612',
      next: 'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/?docket=72483612&page=101',
      results: [scotusEntries72483612Asc().results[0]],
    };
    const cappedUnknown = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_page: 100,
    });
    expect(cappedUnknown.structuredContent).toMatchObject({
      entries_source: 'scotus',
      next_cursor: null,
      entries_overflow: { remaining_entries: null },
    });
  });

  it('maps 404 Invalid page on /scotus-docket-entries/ to entries_page_out_of_range and preserves non-page 404 hints', async () => {
    let scotusStatusBody: { detail: string } = { detail: 'Invalid page.' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/dockets/72483612/')) {
          return Response.json(scotusDocket72483612());
        }
        if (url.pathname.endsWith('/scotus-docket-entries/')) {
          return Response.json(scotusStatusBody, { status: 404 });
        }
        throw new Error(`Unexpected endpoint: ${url.pathname}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    for (const detail of ['Invalid page.', 'Invalid page: Deep API pagination is not supported.']) {
      scotusStatusBody = { detail };
      const outOfRange = await runToolContract(getDocketTool, {
        docket_id: 72483612,
        entries_page: 99,
      });
      expect(outOfRange.structuredContent).toMatchObject({
        error: { data: { reason: 'entries_page_out_of_range' } },
      });
      expect(JSON.stringify(outOfRange.content)).toContain('entries_page');
    }

    scotusStatusBody = { detail: 'Not found.' };
    const notFoundResp = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      entries_page: 1,
    });
    expect(notFoundResp.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: { hint: expect.stringContaining('courtlistener_search_dockets') },
        },
      },
    });
  });

  it('fetches SCOTUS document detail sequentially with 2+N cold and 0 warm requests and reconstructs multi-page plain_text', async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        const path = url.pathname.replace('/api/rest/v4', '');
        requestedPaths.push(path);
        if (path === '/dockets/72483612/') return Response.json(scotusDocket72483612());
        if (path === '/scotus-docket-entries/') return Response.json(scotusEntries72483612Asc());
        if (path === '/scotus-documents/292018/') return Response.json(scotusDocument292018());
        if (path === '/scotus-documents/292019/') return Response.json(scotusDocument292019());
        throw new Error(`Unexpected path: ${path}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const context = { tenantId: 'scotus-seq-tenant' };

    // 2 + 1 = 3 cold requests for a single oversized SCOTUS document, then 0 requests on warm continuations.
    const first = await runToolContract(
      getDocketTool,
      { docket_id: 72483612, document_ids: [292018] },
      { context },
    );
    expect(first.isError).not.toBe(true);
    expect(requestedPaths).toEqual([
      '/dockets/72483612/',
      '/scotus-docket-entries/',
      '/scotus-documents/292018/',
    ]);
    let parsed = getDocketTool.output.parse(first.structuredContent);
    expect(parsed.kind).toBe('outline');
    expect(parsed.entries_source).toBe('scotus');
    expect((first.content[0] as { text: string }).text).toContain('scotus');

    let reconstructed = '';
    let seenUid: string | null | undefined;
    let pages = 0;
    while (parsed.retrieval?.next_cursor) {
      requestedPaths.length = 0;
      const next = await runToolContract(
        getDocketTool,
        {
          docket_id: 72483612,
          document_ids: [292018],
          cursor: parsed.retrieval.next_cursor,
        },
        { context },
      );
      expect(next.isError).not.toBe(true);
      expect(requestedPaths).toEqual([]);
      parsed = getDocketTool.output.parse(next.structuredContent);
      expect(parsed.entries_source).toBe('scotus');
      if (parsed.selected_documents?.[0]?.uid !== undefined) {
        seenUid = parsed.selected_documents[0].uid;
      }
      for (const chunk of parsed.retrieval?.text_chunks ?? []) {
        if (chunk.path === '/selected_documents/0/plain_text') reconstructed += chunk.text;
      }
      expect(++pages).toBeLessThan(20);
    }
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(seenUid).toBe('scotus_292018');
    expect(reconstructed).toBe(scotusDoc292018LargeText);

    // 2 + 2 = 4 sequential cold requests for two documents (sorted order), 0 warm.
    requestedPaths.length = 0;
    const twoDocs = await runToolContract(
      getDocketTool,
      { docket_id: 72483612, document_ids: [292019, 292018] },
      { context },
    );
    expect(twoDocs.isError).not.toBe(true);
    expect(requestedPaths).toEqual([
      '/dockets/72483612/',
      '/scotus-docket-entries/',
      '/scotus-documents/292018/',
      '/scotus-documents/292019/',
    ]);
  });

  it('validates SCOTUS page membership and entry/detail ownership before and after /scotus-documents/ fetches', async () => {
    const requestedPaths: string[] = [];
    let entryDocketOverride: string | null | undefined =
      'https://www.courtlistener.com/api/rest/v4/dockets/72483612/';
    let detailEntryOverride: string | null | undefined =
      'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879174/';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname.replace('/api/rest/v4', '');
        requestedPaths.push(path);
        if (path === '/dockets/72483612/') return Response.json(scotusDocket72483612());
        if (path === '/scotus-docket-entries/') {
          const payload = scotusEntries72483612Asc();
          (payload.results[2] as { docket?: string | null | undefined }).docket =
            entryDocketOverride;
          return Response.json(payload);
        }
        if (path === '/scotus-documents/292018/') {
          const doc = scotusDocument292018();
          (doc as { docket_entry?: string | null | undefined }).docket_entry = detailEntryOverride;
          return Response.json(doc);
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());

    // 1. Absent ID rejects with document_not_on_page BEFORE any /scotus-documents/ request.
    requestedPaths.length = 0;
    const absent = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018, 999999],
    });
    expect(absent.structuredContent).toMatchObject({
      error: { data: { reason: 'document_not_on_page' } },
    });
    expect(requestedPaths).toEqual(['/dockets/72483612/', '/scotus-docket-entries/']);

    // 2. Unverified entry docket URI rejects BEFORE any /scotus-documents/ request.
    for (entryDocketOverride of [
      'https://www.courtlistener.com/api/rest/v4/dockets/999999/',
      null,
      undefined,
    ]) {
      requestedPaths.length = 0;
      const badEntryOwner = await runToolContract(getDocketTool, {
        docket_id: 72483612,
        document_ids: [292018],
      });
      expect(badEntryOwner.structuredContent).toMatchObject({
        error: { data: { reason: 'document_ownership_unverified' } },
      });
      expect(requestedPaths).toEqual(['/dockets/72483612/', '/scotus-docket-entries/']);
    }
    entryDocketOverride = 'https://www.courtlistener.com/api/rest/v4/dockets/72483612/';

    // 3. Mismatched, missing, or wrong-collection docket_entry on /scotus-documents/{id}/ rejects.
    for (detailEntryOverride of [
      'https://www.courtlistener.com/api/rest/v4/scotus-docket-entries/879169/',
      'https://www.courtlistener.com/api/rest/v4/docket-entries/879174/',
      null,
      undefined,
    ]) {
      requestedPaths.length = 0;
      const badDetailOwner = await runToolContract(getDocketTool, {
        docket_id: 72483612,
        document_ids: [292018],
      });
      expect(badDetailOwner.structuredContent).toMatchObject({
        error: { data: { reason: 'document_ownership_unverified' } },
      });
      expect(requestedPaths).toEqual([
        '/dockets/72483612/',
        '/scotus-docket-entries/',
        '/scotus-documents/292018/',
      ]);
    }
  });

  it('propagates /scotus-documents/ 404/403/429/503/network/null-id failures and caller abort cleanly', async () => {
    const requestedPaths: string[] = [];
    let detailResponder: (path: string) => Promise<Response> | Response = () =>
      Response.json({ detail: 'Not found.' }, { status: 404 });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname.replace('/api/rest/v4', '');
        requestedPaths.push(path);
        if (path === '/dockets/72483612/') return Response.json(scotusDocket72483612());
        if (path === '/scotus-docket-entries/') return Response.json(scotusEntries72483612Asc());
        if (path.startsWith('/scotus-documents/')) return detailResponder(path);
        throw new Error(`Unexpected path: ${path}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());

    // 404 -> not_found with SCOTUS document recovery hint.
    const notFound404 = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(notFound404.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: { hint: expect.stringContaining('courtlistener_get_docket') },
        },
      },
    });

    // 200 with null id -> not_found with SCOTUS document recovery hint.
    detailResponder = () => Response.json({ id: null });
    const nullBody = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(nullBody.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'not_found',
          recovery: { hint: expect.stringContaining('courtlistener_get_docket') },
        },
      },
    });

    // 403 -> propagates HTTP error without caching.
    detailResponder = () => Response.json({ detail: 'Forbidden' }, { status: 403 });
    const forbidden = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(forbidden.isError).toBe(true);

    // 429 -> rate_limited with numeric retryAfter; reset pacer afterward so later sub-cases don't wait out the 42s gate.
    detailResponder = () =>
      Response.json({ detail: 'Throttled' }, { status: 429, headers: { 'retry-after': '42' } });
    const throttled = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(throttled.structuredContent).toMatchObject({
      error: { data: { reason: 'rate_limited', retryAfter: 42 } },
    });
    initCourtListenerService(makeMockConfig(), makeMockStorage());

    // 503 -> propagates failure.
    detailResponder = () => Response.json({ detail: 'Unavailable' }, { status: 503 });
    const unavailable = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(unavailable.isError).toBe(true);

    // Network error -> propagates failure.
    detailResponder = () => {
      throw new TypeError('network down');
    };
    const netErr = await runToolContract(getDocketTool, {
      docket_id: 72483612,
      document_ids: [292018],
    });
    expect(netErr.isError).toBe(true);

    // Caller abort during first detail fetch stops before second document is requested.
    const controller = new AbortController();
    requestedPaths.length = 0;
    detailResponder = (path) => {
      if (path === '/scotus-documents/292018/') {
        controller.abort(new DOMException('stop', 'AbortError'));
        return Response.json(scotusDocument292018());
      }
      throw new Error(`Should not have fetched ${path} after abort`);
    };
    const { JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    const aborted = await runToolContract(
      getDocketTool,
      { docket_id: 72483612, document_ids: [292018, 292019] },
      { context: { signal: controller.signal } },
    );
    expect(aborted.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(requestedPaths).toEqual([
      '/dockets/72483612/',
      '/scotus-docket-entries/',
      '/scotus-documents/292018/',
    ]);
  });

  it('enforces strict namespace isolation between PACER and SCOTUS dockets', async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname.replace('/api/rest/v4', '');
        requestedPaths.push(path);
        if (path === '/dockets/5578727/') {
          return Response.json({ id: 5578727, court_id: 'cand', case_name: 'PACER Case' });
        }
        if (path === '/docket-entries/') {
          return Response.json({
            count: 1,
            next: null,
            results: [
              {
                id: 50001,
                docket: 'https://www.courtlistener.com/api/rest/v4/dockets/5578727/',
                entry_number: 1,
                date_filed: '2024-01-01',
                description: 'Complaint',
                // No plain_text on PACER doc — must NEVER fall back to /scotus-documents/.
                recap_documents: [
                  {
                    id: 90001,
                    document_number: '1',
                    attachment_number: null,
                    description: 'Complaint',
                    is_available: true,
                    page_count: 5,
                    filepath_local: null,
                  },
                ],
                // Even if an unexpected scotus_documents field appeared, PACER ignores it.
                scotus_documents: [
                  {
                    id: 292018,
                    document_number: 363400,
                    attachment_number: 1,
                    description: 'Wrong namespace',
                    is_available: true,
                    page_count: 1,
                    filepath_local: null,
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const pacerSelected = await runToolContract(getDocketTool, {
      docket_id: 5578727,
      document_ids: [90001],
    });
    expect(pacerSelected.isError).not.toBe(true);
    expect(requestedPaths).toEqual(['/dockets/5578727/', '/docket-entries/']);
    expect(pacerSelected.structuredContent).toMatchObject({
      entries_source: 'pacer',
      selected_documents: [{ id: 90001, uid: null, text_status: 'not_extracted' }],
    });

    // Trying to select a doc only present in scotus_documents on a PACER docket fails as document_not_on_page.
    requestedPaths.length = 0;
    const crossNamespace = await runToolContract(getDocketTool, {
      docket_id: 5578727,
      document_ids: [292018],
    });
    expect(crossNamespace.structuredContent).toMatchObject({
      error: { data: { reason: 'document_not_on_page' } },
    });
    expect(requestedPaths).toEqual(['/dockets/5578727/', '/docket-entries/']);
  });

  it('gives a Supreme Court recovery hint (not RECAP) on a generic /scotus-docket-entries/ 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname.replace('/api/rest/v4', '');
        if (path === '/dockets/66644635/') {
          return Response.json({
            id: 66644635,
            case_name: 'Stevens v. Rite Aid',
            case_name_full: '',
            court: 'https://www.courtlistener.com/api/rest/v4/courts/scotus/',
            court_id: 'scotus',
            date_filed: '2017-08-11',
            date_terminated: null,
            docket_number: '17-227',
            pacer_case_id: '',
            assigned_to_str: null,
            cause: '',
            jury_demand: '',
            jurisdiction_type: '',
          });
        }
        if (path === '/scotus-docket-entries/') {
          return new Response(JSON.stringify({ detail: 'Not found.' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    );

    initCourtListenerService(makeMockConfig(), makeMockStorage());
    const res = await runToolContract(getDocketTool, { docket_id: 66644635 });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { data: { reason: 'not_found' } },
    });
    const hint = (res.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } })
      .error?.data?.recovery?.hint;
    expect(hint).toContain('Supreme Court');
    expect(hint).not.toContain('RECAP');
  });
});
