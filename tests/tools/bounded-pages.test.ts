/**
 * @fileoverview Positive page-size request boundaries.
 * @module tests/tools/bounded-pages
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCitationsTool } from '@/mcp-server/tools/definitions/get-citations.tool.js';
import { getDocketTool } from '@/mcp-server/tools/definitions/get-docket.tool.js';
import { searchDocketsTool } from '@/mcp-server/tools/definitions/search-dockets.tool.js';
import { searchFinancialDisclosuresTool } from '@/mcp-server/tools/definitions/search-financial-disclosures.tool.js';
import { searchJudgesTool } from '@/mcp-server/tools/definitions/search-judges.tool.js';
import { searchOralArgumentsTool } from '@/mcp-server/tools/definitions/search-oral-arguments.tool.js';
import * as service from '@/services/courtlistener/courtlistener-service.js';

afterEach(() => vi.restoreAllMocks());

import { getPartiesTool } from '@/mcp-server/tools/definitions/get-parties.tool.js';
import { searchOpinionsTool } from '@/mcp-server/tools/definitions/search-opinions.tool.js';

describe('bounded page requests', () => {
  it('retains defaults and rejects nonpositive and fractional sizes', () => {
    expect(searchOpinionsTool.input.parse({ q: 'Brown' }).page_size).toBe(20);
    for (const page_size of [0, -1, 1.5, Infinity, NaN]) {
      expect(searchOpinionsTool.input.safeParse({ q: 'Brown', page_size }).success).toBe(false);
    }
  });
  it('accepts oversized requests without discarding the requested value', () => {
    expect(searchOpinionsTool.input.parse({ q: 'Brown', page_size: 100 }).page_size).toBe(100);
    expect(getPartiesTool.input.parse({ docket_id: 1, page_size: 100 }).page_size).toBe(100);
    expect(
      getDocketTool.input.parse({ docket_id: 1, entries_page_size: 100 }).entries_page_size,
    ).toBe(100);
  });

  for (const tool of [
    searchOpinionsTool,
    searchDocketsTool,
    searchJudgesTool,
    searchOralArgumentsTool,
    searchFinancialDisclosuresTool,
    getCitationsTool,
    getPartiesTool,
    getDocketTool,
  ]) {
    it(`${tool.name} accepts positive requests and rejects invalid sizes`, () => {
      const base =
        tool === getDocketTool || tool === getPartiesTool
          ? { docket_id: 1 }
          : tool === getCitationsTool
            ? { cluster_id: 1 }
            : tool === searchFinancialDisclosuresTool
              ? {}
              : { q: 'Brown' };
      const key = tool === getDocketTool ? 'entries_page_size' : 'page_size';
      expect(tool.input.safeParse({ ...base, [key]: 100 }).success).toBe(true);
      for (const size of [0, -1, 0.5, Infinity, NaN]) {
        expect(tool.input.safeParse({ ...base, [key]: size }).success).toBe(false);
      }
    });
  }

  for (const tool of [
    searchOpinionsTool,
    searchDocketsTool,
    searchJudgesTool,
    searchOralArgumentsTool,
    searchFinancialDisclosuresTool,
  ]) {
    it(`${tool.name} clamps once, preserves full pages and cursor, and renders accounting`, async () => {
      const call = vi.fn().mockResolvedValue({
        total: 25,
        results: Array.from({ length: 25 }, (_, id) => ({ id, cluster_id: id, docket_id: id })),
        nextCursor: 'opaque-next',
      });
      vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
        searchOpinions: call,
        searchDockets: call,
        searchJudges: call,
        searchOralArguments: call,
        searchFinancialDisclosures: call,
      } as unknown as service.CourtListenerService);
      const ctx = createMockContext({
        errors: searchOpinionsTool.errors,
      });
      const raw = { q: 'Brown', page_size: 100 };
      const result =
        tool === searchOpinionsTool
          ? await searchOpinionsTool.handler(searchOpinionsTool.input.parse(raw), ctx)
          : tool === searchDocketsTool
            ? await searchDocketsTool.handler(searchDocketsTool.input.parse(raw), ctx)
            : tool === searchJudgesTool
              ? await searchJudgesTool.handler(searchJudgesTool.input.parse(raw), ctx)
              : tool === searchOralArgumentsTool
                ? await searchOralArgumentsTool.handler(
                    searchOralArgumentsTool.input.parse(raw),
                    ctx,
                  )
                : await searchFinancialDisclosuresTool.handler(
                    searchFinancialDisclosuresTool.input.parse({ page_size: 100 }),
                    ctx,
                  );
      expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page_size: 20 }), ctx);
      expect(result.results).toHaveLength(25);
      expect(result.next_cursor).toBe('opaque-next');
      expect(result.page_sizing).toEqual({
        requested: 100,
        bounded: 20,
        actual: 25,
        upstream: 'minimum_20',
      });
      // All five formatter signatures accept their own schema-parsed result.
      const parsed = tool.output.parse(result);
      expect(parsed.page_sizing).toEqual(result.page_sizing);
      const rendered =
        tool === searchOpinionsTool
          ? searchOpinionsTool.format!(searchOpinionsTool.output.parse(result))
          : tool === searchDocketsTool
            ? searchDocketsTool.format!(searchDocketsTool.output.parse(result))
            : tool === searchJudgesTool
              ? searchJudgesTool.format!(searchJudgesTool.output.parse(result))
              : tool === searchOralArgumentsTool
                ? searchOralArgumentsTool.format!(searchOralArgumentsTool.output.parse(result))
                : searchFinancialDisclosuresTool.format!(
                    searchFinancialDisclosuresTool.output.parse(result),
                  );
      expect(JSON.stringify(rendered)).toContain('requested 100; bounded 20; actual 25');
    });
  }

  it('preserves fixed-size parties pages beyond the bounded request', async () => {
    const call = vi.fn().mockResolvedValue({
      count: 20,
      parties: Array.from({ length: 20 }, (_, id) => ({
        id,
        name: 'Party',
        role: null,
        extra_info: '',
        attorneys: [],
      })),
      next_cursor: 'parties-next',
    });
    vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
      getParties: call,
    } as unknown as service.CourtListenerService);
    const ctx = createMockContext({ errors: getPartiesTool.errors });
    const result = await getPartiesTool.handler(
      getPartiesTool.input.parse({ docket_id: 1, page_size: 100 }),
      ctx,
    );
    expect(call).toHaveBeenCalledExactlyOnceWith(1, undefined, 10, ctx, undefined);
    expect(result.page_sizing).toEqual({
      requested: 100,
      bounded: 10,
      actual: 20,
      upstream: 'fixed_20',
    });
    expect(JSON.stringify(getPartiesTool.format!(result))).toContain('bounded 10');
    expect(result.next_cursor).toBe('parties-next');
    expect(result.parties).toHaveLength(20);
  });

  it('bounds entry requests to 50 while preserving fixed 20-row pages and continuation', async () => {
    const call = vi.fn().mockResolvedValue({
      id: 1,
      docket_entries: Array.from({ length: 20 }, (_, id) => ({ id })),
      docket_entries_next_page: '2',
    });
    vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
      getDocket: call,
    } as unknown as service.CourtListenerService);
    const ctx = createMockContext({ errors: getDocketTool.errors });
    const result = await getDocketTool.handler(
      getDocketTool.input.parse({ docket_id: 1, entries_page_size: 100 }),
      ctx,
    );
    expect(call).toHaveBeenCalledExactlyOnceWith(1, 50, 1, ctx);
    expect(result.page_sizing).toEqual({
      requested: 100,
      bounded: 50,
      actual: 20,
      upstream: 'fixed_20',
    });
    expect(result.entries).toHaveLength(20);
    expect(result.next_cursor).toBe('2');
    expect(JSON.stringify(getDocketTool.format!(result))).toContain(
      'requested 100; bounded 50; actual 20',
    );
  });

  // #113 — accept `limit` as an input alias for `page_size` on all seven
  // paginated tools declaring `page_size`, while keeping `get_docket`
  // (`entries_page_size`) outside scope.
  describe('limit alias for page_size (#113)', () => {
    const pagedTools: Array<{
      tool: AnyToolDefinition;
      base: Record<string, unknown>;
      serviceMethod:
        | 'searchOpinions'
        | 'searchDockets'
        | 'searchJudges'
        | 'searchOralArguments'
        | 'searchFinancialDisclosures'
        | 'getCitedBy'
        | 'getParties';
      bounded: number;
      keywordSearch: boolean;
      mockResult: unknown;
    }> = [
      {
        tool: searchOpinionsTool,
        base: { q: 'Brown' },
        serviceMethod: 'searchOpinions' as const,
        bounded: 20,
        keywordSearch: true,
        mockResult: { total: 1, results: [{ cluster_id: 1 }], nextCursor: null },
      },
      {
        tool: searchDocketsTool,
        base: { q: 'Brown' },
        serviceMethod: 'searchDockets' as const,
        bounded: 20,
        keywordSearch: true,
        mockResult: { total: 1, results: [{ docket_id: 1 }], nextCursor: null },
      },
      {
        tool: searchJudgesTool,
        base: { q: 'Brown' },
        serviceMethod: 'searchJudges' as const,
        bounded: 20,
        keywordSearch: true,
        mockResult: { total: 1, results: [{ id: 1 }], nextCursor: null },
      },
      {
        tool: searchOralArgumentsTool,
        base: { q: 'Brown' },
        serviceMethod: 'searchOralArguments' as const,
        bounded: 20,
        keywordSearch: true,
        mockResult: { total: 1, results: [{ id: 1 }], nextCursor: null },
      },
      {
        tool: searchFinancialDisclosuresTool,
        base: {},
        serviceMethod: 'searchFinancialDisclosures' as const,
        bounded: 20,
        keywordSearch: false,
        mockResult: { total: 1, results: [{ id: 1 }], nextCursor: null },
      },
      {
        tool: getCitationsTool,
        base: { cluster_id: 1 },
        serviceMethod: 'getCitedBy' as const,
        bounded: 20,
        keywordSearch: false,
        mockResult: {
          total: 1,
          results: [
            {
              cluster_id: 2,
              caseName: 'Test v. Case',
              court: 'Ninth Circuit',
              court_id: 'ca9',
              dateFiled: '2020-01-01',
              citation: [],
              citeCount: 0,
              opinions: [],
            },
          ],
          nextCursor: null,
        },
      },
      {
        tool: getPartiesTool,
        base: { docket_id: 1 },
        serviceMethod: 'getParties' as const,
        bounded: 10,
        keywordSearch: false,
        mockResult: {
          count: 1,
          parties: [{ id: 1, name: 'Party', role: null, extra_info: '', attorneys: [] }],
          next_cursor: null,
        },
      },
    ];

    for (const entry of pagedTools) {
      it(`${entry.tool.name} maps limit and case-style Limit identically to page_size without changing inputSchema`, async () => {
        // Wire inputSchema must not expose `limit` (alias stays internal).
        expect('shape' in entry.tool.input && 'limit' in entry.tool.input.shape).toBe(false);

        for (const aliasKey of ['limit', 'Limit'] as const) {
          const call = vi.fn().mockResolvedValue(entry.mockResult);
          vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
            [entry.serviceMethod]: call,
          } as unknown as service.CourtListenerService);

          const withPageSize = await runToolContract(entry.tool, {
            ...entry.base,
            page_size: 5,
          });
          const withAlias = await runToolContract(entry.tool, {
            ...entry.base,
            [aliasKey]: 5,
          });

          expect(withPageSize.isError).not.toBe(true);
          expect(withAlias.isError).not.toBe(true);
          expect(withAlias.structuredContent).toEqual(withPageSize.structuredContent);
          expect(withAlias.content).toEqual(withPageSize.content);
          expect(call).toHaveBeenCalledTimes(2);
          // Compare upstream arguments passed to the service (excluding ctx).
          const stripCtx = (args: unknown[]) =>
            args.filter((a) => !(a && typeof a === 'object' && 'requestId' in a && 'log' in a));
          expect(stripCtx(call.mock.calls[1]!)).toEqual(stripCtx(call.mock.calls[0]!));
          expect(
            (
              withAlias.structuredContent as {
                page_sizing?: { requested: number; bounded: number };
              }
            ).page_sizing,
          ).toMatchObject({ requested: 5, bounded: Math.min(5, entry.bounded) });
          expect(JSON.stringify(withAlias.content)).toContain('requested 5');
        }
      });

      it(`${entry.tool.name} rejects invalid limit values locally before any upstream call`, async () => {
        const call = vi.fn().mockResolvedValue(entry.mockResult);
        vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
          [entry.serviceMethod]: call,
        } as unknown as service.CourtListenerService);

        for (const bad of [0, -1, 1.5]) {
          const res = await runToolContract(entry.tool, { ...entry.base, limit: bad });
          expect(res.isError).toBe(true);
          expect(res.structuredContent).toMatchObject({ error: { code: -32602 } });
          expect(JSON.stringify(res.content)).toContain('Validated limit as page_size.');
        }
        expect(call).not.toHaveBeenCalled();
      });

      it(`${entry.tool.name} rejects competing limit and page_size with an alias recovery hint`, async () => {
        const call = vi.fn().mockResolvedValue(entry.mockResult);
        vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
          [entry.serviceMethod]: call,
        } as unknown as service.CourtListenerService);

        const res = await runToolContract(entry.tool, {
          ...entry.base,
          page_size: 10,
          limit: 5,
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({ error: { code: -32602 } });
        const text = JSON.stringify(res.content);
        expect(text).toContain('limit is an alias of page_size; send one of them, not both.');
        expect(call).not.toHaveBeenCalled();
      });
    }

    for (const entry of pagedTools.filter((t) => t.keywordSearch)) {
      it(`${entry.tool.name} accepts combined query + limit aliases in one call`, async () => {
        const call = vi.fn().mockResolvedValue(entry.mockResult);
        vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
          [entry.serviceMethod]: call,
        } as unknown as service.CourtListenerService);

        const res = await runToolContract(entry.tool, { query: 'security clearance', limit: 5 });
        expect(res.isError).not.toBe(true);
        expect(call).toHaveBeenCalledWith(
          expect.objectContaining({ q: 'security clearance', page_size: 5 }),
          expect.anything(),
        );
      });
    }

    it('keeps courtlistener_get_docket rejecting limit (entries_page_size is outside scope)', async () => {
      const call = vi.fn();
      vi.spyOn(service, 'getCourtListenerService').mockReturnValue({
        getDocket: call,
      } as unknown as service.CourtListenerService);

      const res = await runToolContract(getDocketTool as AnyToolDefinition, {
        docket_id: 1,
        limit: 5,
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ error: { code: -32602 } });
      expect(JSON.stringify(res.content)).toContain('Unrecognized key');
      expect(call).not.toHaveBeenCalled();
    });
  });
});
