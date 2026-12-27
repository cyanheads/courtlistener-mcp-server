/**
 * @fileoverview Search error contracts through real fetch, pacing, retry, and formatting.
 * @module tests/tools/search-query-contracts.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCitationsTool } from '@/mcp-server/tools/definitions/get-citations.tool.js';
import { searchDocketsTool } from '@/mcp-server/tools/definitions/search-dockets.tool.js';
import { searchJudgesTool } from '@/mcp-server/tools/definitions/search-judges.tool.js';
import { searchOpinionsTool } from '@/mcp-server/tools/definitions/search-opinions.tool.js';
import { searchOralArgumentsTool } from '@/mcp-server/tools/definitions/search-oral-arguments.tool.js';
import {
  disposeCourtListenerService,
  getCourtListenerService,
  initCourtListenerService,
} from '@/services/courtlistener/courtlistener-service.js';

const searches = [searchOpinionsTool, searchDocketsTool, searchJudgesTool, searchOralArgumentsTool];
const detail = 'The query contains unbalanced parentheses.';
const queryDiagnostics = [
  detail,
  'The query contains unbalanced quotes.',
  'The query contains an unrecognized proximity token.',
  'The query contains a disallowed wildcard pattern.',
  'The date entered has an invalid format.',
];
const fetchStub = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchStub.mockReset();
  vi.stubGlobal('fetch', fetchStub);
  initCourtListenerService(
    {
      apiToken: 'fixture-token-never-in-output',
      mcpServerVersion: '0.0.0-test',
      rateLimitPerMinute: 10_000,
      rateLimitPerHour: 100_000,
    },
    createInMemoryStorage(),
  );
});

afterEach(() => {
  disposeCourtListenerService();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(searches)('$name keyword aliases', (definition: AnyToolDefinition) => {
  it('passes the trimmed query, court and cursor through the canonical search path', async () => {
    fetchStub.mockImplementation(async () => Response.json({ count: 20, next: null, results: [] }));
    const filters = { court: 'CA9', cursor: 'past-end' };
    const canonical = await runToolContract(definition, { q: 'Loper Bright', ...filters });
    const alias = await runToolContract(definition, { query: '  Loper Bright  ', ...filters });

    expect(alias.isError).not.toBe(true);
    expect(alias.structuredContent).toMatchObject({
      results: [],
      next_cursor: null,
      totalCount: 20,
    });
    expect(alias.structuredContent).toEqual(canonical.structuredContent);
    expect(alias.content).toEqual(canonical.content);
    expect(fetchStub).toHaveBeenCalledTimes(2);
    const [first, second] = fetchStub.mock.calls.map(([url]) => String(url));
    expect(second).toBe(first);
    expect(Object.fromEntries(new URL(second!).searchParams)).toMatchObject({
      q: 'Loper Bright',
      court: 'ca9',
      cursor: 'past-end',
    });
  });

  it('rejects a blank alias before spending a request', async () => {
    const result = await runToolContract(definition, { query: '   ' });
    expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'empty_query' } } });
    expect(JSON.stringify(result.content)).toContain('empty_query');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('rejects competing spellings with an actionable hint', async () => {
    const result = await runToolContract(definition, { q: 'one', query: 'two' });
    const hint = 'query is an alias of q';
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { recovery: { hint: expect.stringContaining(hint) } },
      },
    });
    expect(JSON.stringify(result.content)).toContain(hint);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

it('rejects unrelated keys even when the keyword alias is valid', async () => {
  const result = await runToolContract<AnyToolDefinition>(searchOpinionsTool, {
    query: '*',
    keywords: 'case',
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining('keywords') },
  });
  expect(JSON.stringify(result.content)).toContain('keywords');
  expect(fetchStub).not.toHaveBeenCalled();
});

describe.each(searches)('$name characterization', (definition) => {
  it.each([0, 20])('preserves successful page with %i rows on both surfaces', async (count) => {
    fetchStub.mockImplementation(async () =>
      Response.json({
        count,
        next: count ? 'https://www.courtlistener.com/api/rest/v4/search/?cursor=next-page' : null,
        results: Array.from({ length: count }, (_, i) => ({
          id: i + 1,
          cluster_id: i + 1,
          docket_id: i + 1,
          caseName: `Case ${i}`,
          name: `Judge ${i}`,
        })),
      }),
    );
    const result = await runToolContract(definition, { q: 'case', page_size: 20 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      results: expect.any(Array),
      next_cursor: count ? 'next-page' : null,
      totalCount: count,
    });
    expect(result.structuredContent).toHaveProperty('results.length', count);
    const text = JSON.stringify(result.content);
    expect(text).toContain(`**Returned:** ${count}`);
    if (count) expect(text).toContain('next-page');
    else expect(result.structuredContent).toMatchObject({ notice: expect.any(String) });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(new URL(String(fetchStub.mock.calls[0]![0])).searchParams.get('count')).toBe('20');
  });

  it('preserves an empty terminal cursor page', async () => {
    fetchStub.mockImplementation(async () => Response.json({ count: 21, next: null, results: [] }));
    const result = await runToolContract(definition, { q: 'case', cursor: 'past-end' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      results: [],
      next_cursor: null,
      totalCount: 21,
    });
    expect(JSON.stringify(result.content)).toContain('**Returned:** 0');
    expect(new URL(String(fetchStub.mock.calls[0]![0])).searchParams.get('cursor')).toBe(
      'past-end',
    );
  });

  it.each([
    ['unknown detail', JSON.stringify({ detail: 'Unknown query error' })],
    [
      'generic Elasticsearch error',
      JSON.stringify({ detail: 'Elasticsearch Bad request error. Please review your query.' }),
    ],
    ['form errors', JSON.stringify({ order_by: ['Select a valid choice.'] })],
    ['substring match', JSON.stringify({ detail: `prefix ${detail}` })],
    ['wrong case', JSON.stringify({ detail: detail.toUpperCase() })],
    ['non-string detail', JSON.stringify({ detail: [detail] })],
    ['nested detail', JSON.stringify({ error: { detail } })],
    ['array', JSON.stringify([{ detail }])],
    ['null', 'null'],
    ['string', JSON.stringify(detail)],
    ['prototype-shaped JSON', JSON.stringify({ __proto__: null, constructor: { detail } })],
    ['nested __proto__ detail', `{"__proto__":{"detail":"${detail}"}}`],
    ['HTML', `<html>${detail}</html>`],
    ['malformed JSON', `{"detail":"${detail}`],
    ['empty body', ''],
  ])('preserves generic HTTP 400 for %s', async (_name, body) => {
    fetchStub.mockImplementation(async () => new Response(body, { status: 400 }));
    const result = await runToolContract(definition, { q: 'case' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { status: 400 },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('error.data.body');
    expect(result.structuredContent).not.toHaveProperty('error.data.responseBody');
    if (body) expect(JSON.stringify(result.content)).not.toContain(body);
    expect(JSON.stringify(result)).not.toContain('invalid_query');
    expect(JSON.stringify(result.content)).toContain('Status: 400');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('keeps a truncated error body private without interpreting its embedded diagnostic', async () => {
    const body = JSON.stringify({ padding: 'x'.repeat(2000), detail });
    fetchStub.mockImplementation(async () => new Response(body, { status: 400 }));
    const result = await runToolContract(definition, { q: 'case' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { status: 400 } },
    });
    expect(result.structuredContent).not.toHaveProperty('error.data.body');
    expect(result.structuredContent).not.toHaveProperty('error.data.responseBody');
    expect(JSON.stringify(result.content)).not.toContain('x'.repeat(50));
    expect(JSON.stringify(result)).not.toContain('invalid_query');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('preserves the invalid-cursor 404 path', async () => {
    fetchStub.mockImplementation(async () =>
      Response.json({ detail: 'Invalid cursor' }, { status: 404 }),
    );
    const result = await runToolContract(definition, { q: 'case', cursor: 'invalid' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found', path: '/search/' },
      },
    });
    expect(JSON.stringify(result.content)).toContain('Resource not found: /search/');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it.each([{ q: ' ' }, { q: 'case', page_size: 0 }])(
    'rejects invalid local input %j before fetch',
    async (input) => {
      const result = await runToolContract(definition, input);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('invalid_query');
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );
});

describe('generated citation query characterization', () => {
  it.each(['cited_by', 'citing'] as const)(
    'retains HTTP400 classification for %s queries',
    async (direction) => {
      fetchStub.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/clusters/1/'))
          return Response.json({ id: 1, case_name: 'Source', sub_opinions: [] });
        if (path.endsWith('/opinions/'))
          return Response.json({
            count: 1,
            next: null,
            results: [
              { id: 2, opinions_cited: ['https://www.courtlistener.com/api/rest/v4/opinions/3/'] },
            ],
          });
        if (path.endsWith('/search/')) return Response.json({ detail }, { status: 400 });
        throw new Error(`Unexpected fixture path ${path}`);
      });
      const result = await runToolContract(getCitationsTool, { cluster_id: 1, direction });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { status: 400 } },
      });
      expect(JSON.stringify(result)).not.toContain('invalid_query');
      expect(fetchStub).toHaveBeenCalledTimes(3);
    },
  );
});

describe.each(searches)('$name query-validation regressions (#70)', (definition) => {
  it.each(queryDiagnostics)('classifies the exact diagnostic: %s', async (diagnostic) => {
    fetchStub.mockImplementation(async () =>
      Response.json({ detail: diagnostic }, { status: 400 }),
    );
    const result = await runToolContract(definition, { q: 'private-query:(' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(diagnostic),
        data: { status: 400, reason: 'invalid_query', retryable: false, detail: diagnostic },
      },
    });
    const contract = definition.errors?.find((entry) => entry.reason === 'invalid_query');
    expect(contract).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      retryable: false,
      thrownBy: 'service',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { recovery: { hint: contract!.recovery } } },
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain(diagnostic);
    expect(text).toContain(contract!.recovery);
    expect(text).toContain('reason invalid_query');
    expect(text).toContain('not retryable');
    expect(JSON.stringify(result)).not.toContain('private-query');
    expect(JSON.stringify(result)).not.toContain('fixture-token-never-in-output');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('returns only the recognized diagnostic, without unrelated upstream fields', async () => {
    fetchStub.mockImplementation(async () =>
      Response.json({ detail, private_debug: 'upstream-private-value' }, { status: 400 }),
    );
    const result = await runToolContract(definition, { q: 'case:(' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { detail, reason: 'invalid_query' } },
    });
    expect(JSON.stringify(result)).not.toContain('upstream-private-value');
    expect(fetchStub).toHaveBeenCalledOnce();
  });
});

describe('query classification boundaries', () => {
  it.each([500, 501])(
    'requires an untruncated diagnostic capture (%i byte response)',
    async (bytes) => {
      const base = JSON.stringify({ detail, padding: '' });
      const body = JSON.stringify({
        detail,
        padding: 'x'.repeat(bytes - new TextEncoder().encode(base).byteLength),
      });
      expect(new TextEncoder().encode(body).byteLength).toBe(bytes);
      fetchStub.mockImplementation(async () => new Response(body, { status: 400 }));
      const result = await runToolContract(searchOpinionsTool, { q: 'case:(' });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: bytes === 500 ? JsonRpcErrorCode.ValidationError : JsonRpcErrorCode.InvalidParams,
        },
      });
      expect(JSON.stringify(result).includes('invalid_query')).toBe(bytes === 500);
      expect(fetchStub).toHaveBeenCalledOnce();
    },
  );

  it('retains actual HTTP400 in fetch diagnostics', async () => {
    const log = vi.spyOn(logger, 'error');
    fetchStub.mockImplementation(async () => Response.json({ detail }, { status: 400 }));
    const result = await runToolContract(searchOpinionsTool, { q: 'case:(' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError },
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('with status 400'),
      expect.objectContaining({
        extra: expect.objectContaining({ statusCode: 400, errorSource: 'FetchHttpError' }),
      }),
    );
  });

  it.each([
    [401, JsonRpcErrorCode.Unauthorized],
    [403, JsonRpcErrorCode.Forbidden],
    [422, JsonRpcErrorCode.ValidationError],
  ])('does not reclassify matching text on HTTP%i', async (status, code) => {
    fetchStub.mockImplementation(async () => Response.json({ detail }, { status }));
    const result = await runToolContract(searchOpinionsTool, { q: 'case:(' });
    expect(result.structuredContent).toMatchObject({ error: { code, data: { status } } });
    expect(JSON.stringify(result)).not.toContain('invalid_query');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('does not classify matching text from REST list or POST endpoints', async () => {
    fetchStub.mockImplementation(async () => Response.json({ detail }, { status: 400 }));
    const svc = getCourtListenerService();
    const ctx = createMockContext();
    await expect(svc.listCourts({}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { body: JSON.stringify({ detail }) },
    });
    await expect(svc.lookupCitation('410 U.S. 113', 0, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { body: JSON.stringify({ detail }) },
    });
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it.each([
    { definition: searchOpinionsTool, input: { q: 'case', filed_after: '2020-02-31' } },
    { definition: searchDocketsTool, input: { q: 'case', filed_after: '2020-02-31' } },
    { definition: searchOralArgumentsTool, input: { q: 'case', argued_after: '2020-02-31' } },
  ])('keeps $definition.name date rejection local', async ({ definition, input }) => {
    const result = await runToolContract(definition, input);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_date' } },
    });
    expect(JSON.stringify(result.content)).toContain('YYYY-MM-DD');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([undefined, 120])(
    'retains fail-fast 429 recovery (Retry-After %s)',
    async (retryAfter) => {
      fetchStub.mockImplementation(async () =>
        Response.json(
          { detail },
          {
            status: 429,
            headers: retryAfter !== undefined ? { 'Retry-After': String(retryAfter) } : {},
          },
        ),
      );
      const result = await runToolContract(searchOpinionsTool, { q: 'case' });
      const hint = searchOpinionsTool.errors!.find(
        (entry) => entry.reason === 'rate_limited',
      )!.recovery;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited', retryable: false, recovery: { hint } },
        },
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain(hint);
      if (retryAfter !== undefined) {
        expect(result.structuredContent).toMatchObject({ error: { data: { retryAfter } } });
        expect(text).toContain(`retry after ${retryAfter} s`);
      }
      expect(fetchStub).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { label: 'delta 1s', header: '1' },
    { label: 'delta 0s', header: '0' },
    { label: 'HTTP-date +2s', header: new Date('2026-12-27T12:00:02.000Z').toUTCString() },
  ])(
    'retries HTTP429 with $label then stops at a recognized query failure (#107)',
    async ({ header }) => {
      vi.useFakeTimers({ now: new Date('2026-12-27T12:00:00.000Z') });
      fetchStub
        .mockResolvedValueOnce(
          Response.json({}, { status: 429, headers: { 'Retry-After': header } }),
        )
        .mockImplementation(async () => Response.json({ detail }, { status: 400 }));
      const pending = runToolContract(searchOpinionsTool, { q: 'case:(' });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_query', retryable: false },
        },
      });
      expect(fetchStub).toHaveBeenCalledTimes(2);
    },
  );

  it('retries HTTP503 then stops at a recognized query failure', async () => {
    vi.useFakeTimers();
    fetchStub
      .mockResolvedValueOnce(Response.json({}, { status: 503, headers: { 'Retry-After': '1' } }))
      .mockImplementation(async () => Response.json({ detail }, { status: 400 }));
    const pending = runToolContract(searchOpinionsTool, { q: 'case:(' });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_query', retryable: false },
      },
    });
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('preserves in-flight caller cancellation', async () => {
    vi.useFakeTimers();
    fetchStub.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true,
          });
        }),
    );
    const controller = new AbortController();
    const pending = runToolContract(
      searchOpinionsTool,
      { q: 'case' },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(JSON.stringify(result)).not.toContain('invalid_query');
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it('keeps repeated fetch timeouts bounded by the request deadline', async () => {
    vi.useFakeTimers();
    fetchStub.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true,
          });
        }),
    );
    const started = Date.now();
    const pending = runToolContract(searchOpinionsTool, { q: 'case' });
    await vi.advanceTimersByTimeAsync(90_001);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({ error: { code: JsonRpcErrorCode.Timeout } });
    expect(JSON.stringify(result)).not.toContain('invalid_query');
    expect(fetchStub.mock.calls.length).toBeGreaterThan(1);
    expect(fetchStub.mock.calls.length).toBeLessThanOrEqual(3);
    expect(Date.now() - started).toBe(90_001);
  });
});

// Cloned live CourtListener v4 /search/ captures for #111 and #112.
const capturedOpinionQStar = {
  count: 5827,
  next: 'https://www.courtlistener.com/api/rest/v4/search/?count=20&court=scotus&cursor=cz0yNC4wNTE2MTkmcz0xMDg4MTY4MSZ0PW8mZD0yMDI2LTEyLTI3JnA9Mg%3D%3D&filed_after=2025-01-01&highlight=on&order_by=score+desc&q=%2A&type=o',
  results: [
    {
      cluster_id: 11423501,
      caseName: 'Mullin v. Friends of the Ruidosa Church',
      caseNameFull: '',
      citation: ['610 U.S. 7'],
      citeCount: 0,
      court: 'Supreme Court of the United States',
      court_id: 'scotus',
      dateFiled: '2026-11-09',
      docketNumber: '26A560',
      docket_id: 75091389,
      judge: 'Per Curiam',
      status: 'Published',
      opinions: [
        {
          id: 12105602,
          type: 'combined-opinion',
          author_id: null,
          per_curiam: false,
          download_url: 'https://www.supremecourt.gov/opinions/26pdf/610us1r02_g3bi.pdf',
          local_path: 'pdf/2026/11/09/mullin_v._friends_of_the_ruidosa_church_1.pdf',
          cites: [9431609, 9434078],
          snippet: 'Volume 610 U. S. Part 1 Pages 7-12',
        },
      ],
    },
  ],
};

const capturedDocketQStar = {
  count: 6418,
  next: 'https://www.courtlistener.com/api/rest/v4/search/?count=20&cursor=cz0yNC43JnM9MjQxMzQ4MDUmdD1yJmQ9MjAyNi0xMi0yNyZwPTI%3D&party_name=Purdue+Pharma&q=%2A&type=r',
  results: [
    {
      docket_id: 16199095,
      caseName: 'Purdue Pharma of Puerto Rico',
      case_name_full: '',
      court: 'United States Bankruptcy Court, S.D. New York',
      court_id: 'nysb',
      dateFiled: '2019-09-16',
      dateTerminated: null,
      docketNumber: '19-23658',
      pacer_case_id: '296039',
      assignedTo: 'Sean H. Lane',
      assigned_to_id: 8906,
      referredTo: null,
      referred_to_id: null,
      cause: '',
      juryDemand: '',
      suitNature: '',
      jurisdictionType: '',
      party: ['Purdue Pharma of Puerto Rico', 'United States Trustee'],
      attorney: ['Marshall Scott Huebner', 'Eli J. Vonnegut'],
      firm: ['Davis Polk & Wardwell LLP'],
      recap_documents: [
        {
          id: 107301944,
          uid: null,
          description: '',
          short_description: null,
          document_number: null,
          document_type: 'PACER Document',
          entry_date_filed: '2019-09-20',
          entry_number: null,
          filepath_local: null,
          is_available: false,
          page_count: null,
        },
      ],
    },
  ],
};

const capturedOralArgumentQStar = {
  count: 181,
  next: 'https://www.courtlistener.com/api/rest/v4/search/?argued_after=2024-01-01&count=20&court=scotus&cursor=cz0xMzQ2NzI1NTAwMDAwMC4wJnM9MTA2NzY1JnQ9b2EmZD0yMDI2LTEyLTI3JnA9Mg%3D%3D&highlight=on&q=%2A&type=oa',
  results: [
    {
      id: 108048,
      caseName: 'Dept. of Homeland Security v. D. V. D.',
      court: 'Supreme Court of the United States',
      court_id: 'scotus',
      dateArgued: '2026-12-09',
      docket_id: 75104407,
      docketNumber: '26-426',
      judge: '',
      panel_ids: [77, 1250, 1609, 1691, 1713, 2738, 3045, 3200, 8543],
      duration: 5949,
      download_url: 'http://www.supremecourt.gov/media/audio/mp3files/26-426.mp3',
      local_path: 'mp3/2026/12/09/dept._of_homeland_security_v._d._v._d._cl.mp3',
      snippet: 'We will hear argument first this morning in Case 26-426.',
    },
  ],
};

const capturedJudgesCa9 = {
  count: 115,
  next: 'https://www.courtlistener.com/api/rest/v4/search/?count=20&court=ca9&cursor=cz1DaG95JTJDK0hlcmJlcnQrWW91bmcrQ2hvJnM9NjEyJnQ9cCZkPTIwMjYtMTItMjcmcD0y&type=p',
  results: [
    {
      id: 70,
      name: 'Arthur Lawrence Alarcon',
      gender: 'Male',
      dob: '1925-08-14',
      dob_city: 'Los Angeles',
      dob_state: 'California',
      political_affiliation: ['Democratic'],
      aba_rating: ['Qualified'],
      school: [],
      positions: [
        {
          appointer: 'Carter, Jimmy',
          court_exact: 'ca9',
          court_full_name: 'Court of Appeals for the Ninth Circuit',
          date_start: '1979-11-02',
          date_termination: '2015-01-28',
          job_title: '',
          organization_name: null,
          position_type: 'Judge',
          selection_method: 'Appointment (President)',
          termination_reason: 'Death',
        },
      ],
    },
  ],
};

const capturedJudgesNameAlito = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: 77,
      name: 'Samuel A. Alito Jr.',
      gender: 'Male',
      dob: '1950-01-01',
      dob_city: 'Trenton',
      dob_state: 'New Jersey',
      political_affiliation: ['Republican'],
      aba_rating: ['Well Qualified', 'Well Qualified'],
      school: ['Princeton University', 'Yale University'],
      positions: [
        {
          appointer: 'Bush, George H.W.',
          court_exact: 'ca3',
          court_full_name: 'Court of Appeals for the Third Circuit',
          date_start: '1990-04-30',
          date_termination: '2006-01-31',
          job_title: '',
          organization_name: null,
          position_type: 'Judge',
          selection_method: 'Appointment (President)',
          termination_reason: 'Appointed to Other Judgeship',
        },
        {
          appointer: 'Bush, George W.',
          court_exact: 'scotus',
          court_full_name: 'Supreme Court of the United States',
          date_start: '2006-01-31',
          date_termination: null,
          job_title: '',
          organization_name: null,
          position_type: 'Judge',
          selection_method: 'Appointment (President)',
          termination_reason: '',
        },
        {
          appointer: null,
          court_exact: null,
          court_full_name: null,
          date_start: '1976-01-01',
          date_termination: '1977-01-01',
          job_title: 'Law clerk',
          organization_name: 'Hon. Leonard I. Garth, U.S. Court of Appeals for the Third Circuit',
          position_type: null,
          selection_method: '',
          termination_reason: '',
        },
      ],
    },
  ],
};

const capturedJudgesQAlitoNameOldham = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: 8616,
      name: 'Andrew Stephen Oldham',
      gender: 'Male',
      dob: '1978-01-01',
      dob_city: 'Richmond',
      dob_state: 'Virginia',
      political_affiliation: ['Republican'],
      aba_rating: ['Well Qualified'],
      school: [
        'University of Virginia-Main Campus',
        'University of Cambridge',
        'Harvard University',
      ],
      positions: [
        {
          appointer: null,
          court_exact: 'scotus',
          court_full_name: 'Supreme Court of the United States',
          date_start: '2008-01-01',
          date_termination: '2009-01-01',
          job_title: '',
          organization_name: null,
          position_type: 'Clerk',
          selection_method: '',
          termination_reason: '',
        },
      ],
    },
  ],
};

const capturedJudgesQAlito = {
  count: 4,
  next: null,
  previous: null,
  results: [
    capturedJudgesNameAlito.results[0]!,
    {
      id: 15376,
      name: 'Steven James Menashi',
      gender: 'Male',
      dob: '1979-01-01',
      dob_city: 'White Plains',
      dob_state: 'New York',
      political_affiliation: ['Republican', 'Republican'],
      aba_rating: [],
      school: ['Dartmouth College', 'Stanford University'],
      positions: [
        {
          appointer: null,
          court_exact: 'scotus',
          court_full_name: 'Supreme Court of the United States',
          date_start: '2010-01-01',
          date_termination: '2011-01-01',
          job_title: '',
          organization_name: null,
          position_type: 'Clerk',
          selection_method: '',
          termination_reason: '',
        },
      ],
    },
    capturedJudgesQAlitoNameOldham.results[0]!,
    {
      id: 8620,
      name: 'Michael Hun Park',
      gender: 'Male',
      dob: '1976-01-01',
      dob_city: 'St. Paul',
      dob_state: 'Minnesota',
      political_affiliation: ['Republican'],
      aba_rating: ['Well Qualified'],
      school: ['Princeton University', 'Yale University'],
      positions: [
        {
          appointer: null,
          court_exact: 'ca3',
          court_full_name: 'Court of Appeals for the Third Circuit',
          date_start: '2001-01-01',
          date_termination: '2002-01-01',
          job_title: '',
          organization_name: null,
          position_type: 'Clerk',
          selection_method: '',
          termination_reason: '',
        },
      ],
    },
  ],
};

describe('pre-change input-handling characterization', () => {
  it.each(searches)(
    '$name rejects explicit empty q and query alias even with valid filters (#39)',
    async (definition: AnyToolDefinition) => {
      for (const input of [
        { q: '', court: 'scotus' },
        { q: '   ', court: 'scotus' },
        { query: '', court: 'scotus' },
        { query: '   ', court: 'scotus' },
        { q: '', court: 'scotus', page_size: '10' },
      ]) {
        const result = await runToolContract(definition, input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'empty_query' } },
        });
        expect(JSON.stringify(result.content)).toContain('empty_query');
      }
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it('keeps explicit q: "" rejected even when blank_as_absent repairs an empty enum field', async () => {
    const opinionsResult = await runToolContract<AnyToolDefinition>(searchOpinionsTool, {
      q: '',
      status: '',
    });
    expect(opinionsResult.isError).toBe(true);
    expect(opinionsResult.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'empty_query' } },
    });

    const judgesResult = await runToolContract<AnyToolDefinition>(searchJudgesTool, {
      q: '',
      political_affiliation: '',
    });
    expect(judgesResult.isError).toBe(true);
    expect(judgesResult.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'empty_query' } },
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([
    { definition: searchOpinionsTool, input: { q: 'patent', filed_after: '   ' } },
    { definition: searchDocketsTool, input: { q: 'patent', filed_after: '   ' } },
    { definition: searchOralArgumentsTool, input: { q: 'patent', argued_after: '   ' } },
    { definition: searchOpinionsTool, input: { q: 'patent', filed_after: ' 2020-01-01 ' } },
  ])(
    '$definition.name preserves invalid_date for blank or padded dates when q is supplied',
    async ({ definition, input }) => {
      const result = await runToolContract(definition, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_date' } },
      });
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it('search_judges with q: "Alito" returns all 4 full-text matches on both surfaces', async () => {
    fetchStub.mockImplementation(async () => Response.json(structuredClone(capturedJudgesQAlito)));
    const result = await runToolContract(searchJudgesTool, { q: 'Alito' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalCount: 4,
      results: [
        { person_id: 77, name: 'Samuel A. Alito Jr.' },
        { person_id: 15376, name: 'Steven James Menashi' },
        { person_id: 8616, name: 'Andrew Stephen Oldham' },
        { person_id: 8620, name: 'Michael Hun Park' },
      ],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('Samuel A. Alito Jr.');
    expect(text).toContain('Andrew Stephen Oldham');
    expect(fetchStub).toHaveBeenCalledOnce();
  });
});

describe('filter-only searches without q (#111)', () => {
  it.each([
    {
      definition: searchOpinionsTool,
      filters: { court: 'scotus', filed_after: '2025-01-01' },
      fixture: capturedOpinionQStar,
      expectedParams: { type: 'o', q: '*', court: 'scotus', filed_after: '2025-01-01' },
      expectedRow: { cluster_id: 11423501, case_name: 'Mullin v. Friends of the Ruidosa Church' },
      expectedText: 'Mullin v. Friends of the Ruidosa Church',
    },
    {
      definition: searchDocketsTool,
      filters: { party_name: 'Purdue Pharma' },
      fixture: capturedDocketQStar,
      expectedParams: { type: 'r', q: '*', party_name: 'Purdue Pharma' },
      expectedRow: { docket_id: 16199095, case_name: 'Purdue Pharma of Puerto Rico' },
      expectedText: 'Purdue Pharma of Puerto Rico',
    },
    {
      definition: searchJudgesTool,
      filters: { court: 'ca9' },
      fixture: capturedJudgesCa9,
      expectedParams: { type: 'p', q: '*', court: 'ca9' },
      expectedRow: { person_id: 70, name: 'Arthur Lawrence Alarcon' },
      expectedText: 'Arthur Lawrence Alarcon',
    },
    {
      definition: searchOralArgumentsTool,
      filters: { court: 'scotus', argued_after: '2024-01-01' },
      fixture: capturedOralArgumentQStar,
      expectedParams: { type: 'oa', q: '*', court: 'scotus', argued_after: '2024-01-01' },
      expectedRow: { audio_id: 108048, case_name: 'Dept. of Homeland Security v. D. V. D.' },
      expectedText: 'Dept. of Homeland Security v. D. V. D.',
    },
  ])(
    '$definition.name sends q=* and matches explicit q: "*" identically',
    async ({ definition, filters, fixture, expectedParams, expectedRow, expectedText }) => {
      fetchStub.mockImplementation(async () => Response.json(structuredClone(fixture)));
      const omittedQ = await runToolContract(definition, filters);
      const starQ = await runToolContract(definition, { q: '*', ...filters });

      expect(omittedQ.isError).not.toBe(true);
      expect(omittedQ.structuredContent).toMatchObject({
        totalCount: fixture.count,
        results: [expectedRow],
      });
      expect(omittedQ.structuredContent).toEqual(starQ.structuredContent);
      expect(omittedQ.content).toEqual(starQ.content);
      expect(JSON.stringify(omittedQ.content)).toContain(expectedText);
      if (definition === searchOpinionsTool) {
        expect(omittedQ.structuredContent).toMatchObject({ effectiveQuery: '*' });
      }

      expect(fetchStub).toHaveBeenCalledTimes(2);
      const [firstUrl, secondUrl] = fetchStub.mock.calls.map(([url]) => String(url));
      expect(firstUrl).toBe(secondUrl);
      expect(Object.fromEntries(new URL(firstUrl!).searchParams)).toMatchObject(expectedParams);
    },
  );

  it.each([
    {
      definition: searchOpinionsTool,
      input: { status: 'Unpublished' },
      param: ['stat_Unpublished', 'on'],
    },
    {
      definition: searchOpinionsTool,
      input: { filed_before: '2026-12-31' },
      param: ['filed_before', '2026-12-31'],
    },
    { definition: searchDocketsTool, input: { court: 'nysb' }, param: ['court', 'nysb'] },
    {
      definition: searchDocketsTool,
      input: { filed_after: '2019-01-01' },
      param: ['filed_after', '2019-01-01'],
    },
    {
      definition: searchDocketsTool,
      input: { filed_before: '2020-01-01' },
      param: ['filed_before', '2020-01-01'],
    },
    {
      definition: searchJudgesTool,
      input: { appointer: '  Bush  ' },
      param: ['appointer', 'Bush'],
    },
    {
      definition: searchJudgesTool,
      input: { political_affiliation: 'r' },
      param: ['political_affiliation', 'r'],
    },
    {
      definition: searchOralArgumentsTool,
      input: { argued_before: '2026-12-31' },
      param: ['argued_before', '2026-12-31'],
    },
  ] as const)(
    '$definition.name accepts single-filter omitted-q input $input',
    async ({ definition, input, param }) => {
      fetchStub.mockImplementation(async () =>
        Response.json({ count: 0, next: null, results: [] }),
      );
      const result = await runToolContract(definition, input);
      expect(result.isError).not.toBe(true);
      expect(fetchStub).toHaveBeenCalledOnce();
      const params = new URL(String(fetchStub.mock.calls[0]![0])).searchParams;
      expect(params.get('q')).toBe('*');
      expect(params.get(param[0])).toBe(param[1]);
    },
  );

  it.each([
    {
      definition: searchOpinionsTool,
      invalidInputs: [
        {},
        { page_size: 5, cursor: 'abc' },
        { order_by: 'dateFiled desc', include: ['cites'] },
        { court: '' },
        { court: '   ' },
        { court: ',,,' },
        { court: ' , \t , ' },
        { filed_after: '' },
        { filed_after: '   ' },
        { filed_before: '   ' },
        { status: '' },
      ],
    },
    {
      definition: searchDocketsTool,
      invalidInputs: [
        {},
        { page_size: 5, cursor: 'abc', include: ['parties'] },
        { court: '' },
        { court: '   ' },
        { court: ',,,' },
        { party_name: '' },
        { party_name: '   ' },
        { filed_after: '' },
        { filed_after: '   ' },
        { filed_before: '   ' },
      ],
    },
    {
      definition: searchJudgesTool,
      invalidInputs: [
        {},
        { page_size: 5, cursor: 'abc' },
        { court: '' },
        { court: '   ' },
        { court: ',,,' },
        { name: '' },
        { name: '   ' },
        { appointer: '' },
        { appointer: '   ' },
        { political_affiliation: '' },
      ],
    },
    {
      definition: searchOralArgumentsTool,
      invalidInputs: [
        {},
        { page_size: 5, cursor: 'abc' },
        { court: '' },
        { court: '   ' },
        { court: ',,,' },
        { argued_after: '' },
        { argued_after: '   ' },
        { argued_before: '   ' },
      ],
    },
  ])(
    '$definition.name rejects omitted q without a non-empty filter before fetching',
    async ({ definition, invalidInputs }) => {
      for (const input of invalidInputs) {
        const result = await runToolContract(definition, input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'empty_query' } },
        });
        expect(JSON.stringify(result.content)).toContain('empty_query');
      }
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it.each([
    { definition: searchOpinionsTool, input: { filed_after: '2020-02-31' } },
    { definition: searchOpinionsTool, input: { court: 'scotus', filed_before: '   ' } },
    { definition: searchDocketsTool, input: { filed_after: '2020-02-31' } },
    { definition: searchDocketsTool, input: { party_name: 'Purdue Pharma', filed_before: '   ' } },
    { definition: searchOralArgumentsTool, input: { argued_after: '2020-02-31' } },
    { definition: searchOralArgumentsTool, input: { court: 'scotus', argued_before: '   ' } },
  ])(
    '$definition.name rejects invalid date with omitted q as invalid_date before fetching',
    async ({ definition, input }) => {
      const result = await runToolContract(definition, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_date' } },
      });
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      definition: searchOpinionsTool,
      input: { court: 'SCOTUS, newCourtZZ', filed_after: '2025-01-01', status: 'Unpublished' },
      expectedParts: [
        'court="scotus newCourtZZ"',
        'filed_after=2025-01-01',
        'status=Unpublished',
        'courtlistener_lookup_courts',
      ],
    },
    {
      definition: searchDocketsTool,
      input: { party_name: 'Purdue Pharma', court: 'nysb', filed_after: '2020-01-01' },
      expectedParts: ['court="nysb"', 'party="Purdue Pharma"', 'filed_after=2020-01-01'],
    },
    {
      definition: searchJudgesTool,
      input: { name: 'Alito', appointer: 'Bush', court: 'scotus', political_affiliation: 'r' },
      expectedParts: ['name="Alito"', 'appointer="Bush"', 'court="scotus"', 'affiliation=r'],
    },
    {
      definition: searchOralArgumentsTool,
      input: { court: 'scotus', argued_after: '2025-01-01', argued_before: '2025-12-31' },
      expectedParts: ['court="scotus"', 'argued_after=2025-01-01', 'argued_before=2025-12-31'],
    },
  ])(
    '$definition.name formats empty filter-only notices cleanly without undefined or "*"',
    async ({ definition, input, expectedParts }) => {
      fetchStub.mockImplementation(async () =>
        Response.json({ count: 0, next: null, results: [] }),
      );
      const result = await runToolContract(definition, input);
      expect(result.isError).not.toBe(true);
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(typeof notice).toBe('string');
      expect(notice).not.toContain('undefined');
      expect(notice).not.toContain('*');
      const contentText = JSON.stringify(result.content);
      for (const part of expectedParts) {
        expect(notice).toContain(part);
        expect(contentText).toContain(part.replaceAll('"', '\\"'));
      }
      if (definition === searchOpinionsTool) {
        expect(result.structuredContent).toMatchObject({ effectiveQuery: '*' });
      }
    },
  );
});

describe('search_judges name filter (#112)', () => {
  it('supports standalone name filter without q using captured Alito payload', async () => {
    fetchStub.mockImplementation(async () =>
      Response.json(structuredClone(capturedJudgesNameAlito)),
    );
    const result = await runToolContract(searchJudgesTool, { name: '  Alito  ' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      next_cursor: null,
      results: [
        {
          person_id: 77,
          name: 'Samuel A. Alito Jr.',
          current_position: {
            court_id: 'scotus',
            appointer: 'Bush, George W.',
            date_start: '2006-01-31',
            date_termination: null,
          },
        },
      ],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('Samuel A. Alito Jr.');
    expect(text).toContain('scotus');
    expect(fetchStub).toHaveBeenCalledOnce();
    const params = Object.fromEntries(new URL(String(fetchStub.mock.calls[0]![0])).searchParams);
    expect(params).toMatchObject({ type: 'p', q: '*', name: 'Alito' });
  });

  it('combines name with q (AND) using captured Oldham clerkship payload', async () => {
    fetchStub.mockImplementation(async () =>
      Response.json(structuredClone(capturedJudgesQAlitoNameOldham)),
    );
    const result = await runToolContract(searchJudgesTool, { q: 'Alito', name: 'Oldham' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalCount: 1,
      results: [{ person_id: 8616, name: 'Andrew Stephen Oldham' }],
    });
    expect(JSON.stringify(result.content)).toContain('Andrew Stephen Oldham');
    expect(fetchStub).toHaveBeenCalledOnce();
    const params = Object.fromEntries(new URL(String(fetchStub.mock.calls[0]![0])).searchParams);
    expect(params).toMatchObject({ type: 'p', q: 'Alito', name: 'Oldham' });
  });

  it('forwards name alongside q, appointer, court, and political_affiliation', async () => {
    fetchStub.mockImplementation(async () => Response.json({ count: 0, next: null, results: [] }));
    const result = await runToolContract(searchJudgesTool, {
      q: 'clerk',
      name: '  Oldham  ',
      appointer: '  Trump  ',
      court: 'CA5',
      political_affiliation: 'r',
    });
    expect(result.isError).not.toBe(true);
    const params = Object.fromEntries(new URL(String(fetchStub.mock.calls[0]![0])).searchParams);
    expect(params).toMatchObject({
      type: 'p',
      q: 'clerk',
      name: 'Oldham',
      appointer: 'Trump',
      court: 'ca5',
      political_affiliation: 'r',
    });
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain('clerk');
    expect(notice).toContain('name="Oldham"');
    expect(notice).toContain('appointer="Trump"');
    expect(notice).toContain('court="ca5"');
    expect(notice).toContain('affiliation=r');
    expect(JSON.stringify(result.content)).toContain('name=\\"Oldham\\"');
  });

  it('omits whitespace-only name, appointer, and party_name from upstream URLs when q is set', async () => {
    fetchStub.mockImplementation(async () => Response.json({ count: 0, next: null, results: [] }));
    await runToolContract(searchJudgesTool, { q: 'Alito', name: '   ', appointer: '   ' });
    const judgeParams = new URL(String(fetchStub.mock.calls[0]![0])).searchParams;
    expect(judgeParams.get('q')).toBe('Alito');
    expect(judgeParams.has('name')).toBe(false);
    expect(judgeParams.has('appointer')).toBe(false);

    await runToolContract(searchDocketsTool, { q: 'Purdue', party_name: '   ' });
    const docketParams = new URL(String(fetchStub.mock.calls[1]![0])).searchParams;
    expect(docketParams.get('q')).toBe('Purdue');
    expect(docketParams.has('party_name')).toBe(false);
  });
});
