/**
 * @fileoverview Full-text search across CourtListener's 9M+ court opinion corpus.
 * @module mcp-server/tools/definitions/search-opinions.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { courtFilterGuidance, normalizeCourtFilter } from '@/services/courtlistener/court-names.js';
import {
  getCourtListenerService,
  OPINION_ORDERS,
  OPINION_STATUSES,
} from '@/services/courtlistener/courtlistener-service.js';
import { findInvalidDates, ISO_DATE_HINT } from '@/services/courtlistener/dates.js';
import {
  formatPageSizing,
  PageSizing,
  pageSizing,
} from '@/services/courtlistener/page-metadata.js';
import { escapeText, readableText, unhighlight } from '@/services/courtlistener/readable-text.js';
import { toStorageUrl } from '@/services/courtlistener/uri.js';

export const searchOpinionsTool = tool('courtlistener_search_opinions', {
  title: 'Search Court Opinions',
  description:
    'Full-text search across 9M+ written US court opinions with field-level filtering. Returns opinion cluster summaries with case metadata, citations, text previews, and individual opinion variants. Supports CourtListener field syntax (caseName:"roe v wade", court_id:scotus, judge:"Alito") and boolean operators (AND, OR, NOT). Use courtlistener_lookup_courts to find court IDs. CourtListener publishes free-tier limits of 5 req/min, 50/hr, 125/day; actual limits vary by token tier.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
  inputAliases: { query: 'q', limit: 'page_size' },

  input: z.object({
    q: z
      .string()
      .trim()
      .optional()
      .describe(
        'Full-text query. Optional when at least one filter (court, filed_after, filed_before, status) is set — omit q or pass "*" for a filter-only search. Supports field syntax (caseName:"roe v wade", court_id:scotus, judge:"Alito") and boolean operators (AND, OR, NOT).',
      ),
    court: z
      .string()
      .optional()
      .describe(
        'Filter by one court ID or a space-separated list (e.g., "scotus ca9"). Use courtlistener_lookup_courts to find court IDs.',
      ),
    filed_after: z
      .string()
      .optional()
      .describe(
        'Earliest filing date (ISO 8601, e.g., "2020-01-01"). Narrows search to opinions filed on or after this date.',
      ),
    filed_before: z
      .string()
      .optional()
      .describe(
        'Latest filing date (ISO 8601). Narrows search to opinions filed before or on this date.',
      ),
    status: z
      .enum(OPINION_STATUSES)
      .optional()
      .describe(
        'Opinion publication status. "Published": precedential. "Unpublished": not citable as precedent in most jurisdictions. "Errata": corrections. "Separate": separate opinion filed outside main cluster. "In-chambers": single-justice order. "Relating-to": companion or related-case order. Omit to use CourtListener’s Published default.',
      ),
    order_by: z
      .enum(OPINION_ORDERS)
      .optional()
      .default('score desc')
      .describe(
        'Result ordering. "score desc" (default) ranks by relevance. "citeCount desc" surfaces most-cited opinions first.',
      ),
    page_size: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(20)
      .describe(
        'Positive requested page size (default 20), bounded to 20 before retrieval. Upstream search has a 20-row minimum; empty and final pages can be smaller. Full upstream pages and continuation are preserved; page_sizing reports requested, bounded and actual sizes.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Pagination cursor from a previous response's next_cursor field. Omit for the first page.",
      ),
    include: z
      .array(z.enum(['cites']))
      .optional()
      .describe('Include cited opinion IDs for each variant with ["cites"].'),
  }),

  output: z.object({
    page_sizing: PageSizing.optional(),
    results: z
      .array(
        z
          .object({
            cluster_id: z
              .number()
              .describe(
                'Opinion cluster ID — pass to courtlistener_get_opinion or courtlistener_get_citations.',
              ),
            case_name: z.string().describe('Short case name (e.g., "Roe v. Wade").'),
            case_name_full: z.string().describe('Full case name with parties.'),
            court: z.string().describe('Court display name.'),
            court_id: z
              .string()
              .describe('Court identifier for use in subsequent filter parameters.'),
            date_filed: z.string().describe('Date the opinion was filed (YYYY-MM-DD).'),
            docket_number: z.string().describe('Docket number for this case.'),
            docket_id: z.number().describe('Docket ID — pass to courtlistener_get_docket.'),
            citations: z
              .array(z.string())
              .describe('Formatted citation strings (e.g., "410 U.S. 113").'),
            cite_count: z
              .number()
              .describe('Number of times this opinion has been cited by other opinions.'),
            judges: z.string().describe('Judge names associated with the opinion.'),
            status: z.string().describe('Publication status (Published, Unpublished, etc.).'),
            snippet: z
              .string()
              .describe(
                'Preview from the first opinion variant with an excerpt. Uses query context when available. Filter-only or field-only queries may yield opening text or an empty excerpt.',
              ),
            opinions: z
              .array(
                z
                  .object({
                    id: z
                      .number()
                      .describe(
                        'Opinion ID for this variant — identifies one opinion within the cluster (the cluster itself is cluster_id).',
                      ),
                    type: z
                      .string()
                      .describe(
                        'Variant type as an expanded label (e.g. "combined-opinion", "lead-opinion", "dissent").',
                      ),
                    author_id: z
                      .number()
                      .nullable()
                      .describe(
                        'Person ID of the authoring judge — pass to courtlistener_get_judge; null when unattributed.',
                      ),
                    per_curiam: z
                      .boolean()
                      .describe('True when the opinion was issued per curiam (by the court).'),
                    download_url: z
                      .string()
                      .nullable()
                      .describe(
                        "URL of the originating court's copy; null when none was recorded. Often plain HTTP and prone to rot — prefer local_path.",
                      ),
                    local_path: z
                      .string()
                      .nullable()
                      .describe(
                        'CourtListener-hosted copy of the source document (https://storage.courtlistener.com/...); null if not stored.',
                      ),
                    cites: z
                      .array(z.number())
                      .optional()
                      .describe(
                        'Opinion IDs this variant cites. These are opinion-level IDs, not cluster IDs — courtlistener_get_opinion and courtlistener_get_citations both take a cluster_id, so do not pass these values to them directly.',
                      ),
                  })
                  .describe('One opinion variant within the cluster.'),
              )
              .describe(
                'Opinion variants filed in this case (majority, concurrence, dissent, per curiam). Empty when upstream returned none.',
              ),
          })
          .describe('Opinion cluster summary.'),
      )
      .describe('Matching opinion cluster summaries.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Pagination cursor for the next page; null when no more results.'),
  }),

  // Agent-facing context: total match count, echoed query/filters, and recovery hint
  // on empty pages — on both structuredContent and content[] without a format() entry.
  enrichment: {
    totalCount: z.number().describe('Total matching opinions in the corpus.'),
    effectiveQuery: z.string().describe('Query terms sent to CourtListener.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery hint when results are empty — echoes filters and suggests how to broaden.',
      ),
  },

  errors: [
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CourtListener rejects caller-authored query or filter syntax with a recognized diagnostic.',
      retryable: false,
      recovery:
        'Correct the query or filter syntax described by the diagnostic before searching again; check parentheses, quotes, proximity operators, wildcard patterns, and relative dates.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: '429 from CourtListener, or no request slot opened within the wait budget.',
      retryable: false,
      recovery:
        'Wait out the Retry-After interval reported on the error before calling again. CourtListener throttles per minute, hour, and day, so an immediate retry fails.',
      thrownBy: 'service',
    },
    {
      reason: 'empty_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'q is empty or whitespace-only after trimming, or q is omitted without any non-empty filter — no request is sent.',
      recovery:
        'Supply search terms in q, omit q with a filter, or use q: "*" for a filter-only search.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'filed_after or filed_before is not a valid ISO 8601 calendar date.',
      recovery: 'Pass each date filter as a real YYYY-MM-DD calendar date, for example 2020-01-01.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('courtlistener_search_opinions', { q: input.q, court: input.court });

    // Guard before the service call: both rejections would otherwise spend one of the
    // free tier's published 125 daily requests (actual limits vary by token tier) on
    // input that cannot return useful data.
    const normalizedCourt = normalizeCourtFilter(input.court);
    if (input.q !== undefined && !input.q) {
      throw ctx.fail('empty_query', 'The q parameter is empty or whitespace-only.');
    }
    const hasFilter = Boolean(
      normalizedCourt || input.filed_after?.trim() || input.filed_before?.trim() || input.status,
    );
    if (input.q === undefined && !hasFilter) {
      throw ctx.fail(
        'empty_query',
        'Provide search terms in q, or omit q with at least one non-empty filter (court, filed_after, filed_before, or status).',
      );
    }
    const effectiveQuery = input.q ?? '*';

    const invalidDates = findInvalidDates({
      filed_after: input.filed_after,
      filed_before: input.filed_before,
    });
    if (invalidDates.length > 0) {
      throw ctx.fail(
        'invalid_date',
        `Invalid date filter: ${invalidDates.join(', ')}. ${ISO_DATE_HINT}`,
      );
    }

    const svc = getCourtListenerService();

    const data = await svc.searchOpinions(
      {
        q: effectiveQuery,
        court: input.court,
        filed_after: input.filed_after,
        filed_before: input.filed_before,
        status: input.status,
        order_by: input.order_by,
        page_size: Math.min(input.page_size, 20),
        cursor: input.cursor,
      },
      ctx,
    );

    const includeCites = input.include?.includes('cites');
    const results = data.results.map((r) => {
      const variants = r.opinions ?? [];
      return {
        cluster_id: r.cluster_id,
        case_name: unhighlight(r.caseName ?? ''),
        case_name_full: unhighlight(r.caseNameFull ?? ''),
        court: r.court ?? '',
        court_id: r.court_id ?? '',
        date_filed: r.dateFiled ?? '',
        docket_number: unhighlight(r.docketNumber ?? ''),
        docket_id: r.docket_id ?? 0,
        citations: (r.citation ?? []).map(unhighlight),
        cite_count: r.citeCount ?? 0,
        judges: r.judge ?? '',
        status: r.status ?? '',
        // v4 carries the matched excerpt per opinion variant, never on the cluster row.
        // Nothing marks which variant matched, so take the first that has one.
        snippet: readableText(variants.find((o) => o.snippet)?.snippet ?? ''),
        opinions: variants.map((o) => ({
          id: o.id,
          type: o.type ?? '',
          author_id: o.author_id ?? null,
          per_curiam: o.per_curiam ?? false,
          download_url: o.download_url ?? null,
          local_path: toStorageUrl(o.local_path ?? null),
          ...(includeCites && { cites: o.cites ?? [] }),
        })),
      };
    });

    ctx.log.info('courtlistener_search_opinions complete', {
      total: data.total,
      returned: results.length,
    });

    ctx.enrich.total(data.total);
    ctx.enrich.echo(effectiveQuery);
    if (results.length === 0) {
      const filters: string[] = [];
      if (normalizedCourt) filters.push(`court="${normalizedCourt}"`);
      if (input.filed_after) filters.push(`filed_after=${input.filed_after}`);
      if (input.filed_before) filters.push(`filed_before=${input.filed_before}`);
      if (input.status) filters.push(`status=${input.status}`);
      const filterHint = filters.length > 0 ? ` with filters: ${filters.join(', ')}` : '';
      const target =
        input.q !== undefined ? `"${input.q}"${filterHint}` : `filters: ${filters.join(', ')}`;
      ctx.enrich.notice(
        `No opinions matched ${target}. Try broadening filters, checking field syntax, or revising search terms.${courtFilterGuidance(input.court)}`,
      );
    }

    return {
      results,
      next_cursor: data.nextCursor,
      page_sizing: pageSizing(input.page_size, 20, results.length, 'minimum_20'),
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## CourtListener Opinion Search`,
      formatPageSizing(result.page_sizing),
      `**Returned:** ${result.results.length}`,
    ];

    if (result.results.length === 0) {
      lines.push(
        '\n> No opinions matched the query. Try broadening filters or revising search terms.',
      );
    }

    for (const r of result.results) {
      lines.push(`\n### ${r.case_name}`);
      if (r.case_name_full && r.case_name_full !== r.case_name) {
        lines.push(`*${r.case_name_full}*`);
      }
      lines.push(
        `**Cluster ID:** ${r.cluster_id} | **Court:** ${r.court} (${r.court_id}) | **Filed:** ${r.date_filed}`,
      );
      lines.push(
        `**Docket:** ${r.docket_number} (ID: ${r.docket_id}) | **Status:** ${r.status} | **Citations:** ${r.cite_count}`,
      );
      if (r.citations.length > 0) {
        lines.push(`**Citation strings:** ${r.citations.join(', ')}`);
      }
      if (r.judges) lines.push(`**Judges:** ${r.judges}`);
      if (r.snippet) lines.push(`*${escapeText(r.snippet)}*`);

      if (r.opinions.length > 0) {
        lines.push('**Opinions in this cluster:**');
        for (const o of r.opinions) {
          const curiam = o.per_curiam ? ' (per_curiam)' : '';
          const author = o.author_id != null ? ` | author_id ${o.author_id}` : '';
          lines.push(`  - Opinion ID ${o.id} — ${o.type}${curiam}${author}`);
          if (o.local_path) lines.push(`    CourtListener copy: ${o.local_path}`);
          if (o.download_url) lines.push(`    Court copy (download_url): ${o.download_url}`);
          if (o.cites?.length) {
            lines.push(`    Cites ${o.cites.length} opinions: ${o.cites.join(', ')}`);
          } else if (o.cites) {
            lines.push('    Cites 0 opinions.');
          }
        }
      }
    }

    if (result.next_cursor) {
      lines.push(`\n**Next page cursor:** \`${result.next_cursor}\``);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
