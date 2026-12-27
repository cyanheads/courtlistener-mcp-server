/**
 * @fileoverview Search CourtListener appellate oral argument audio recordings.
 * @module mcp-server/tools/definitions/search-oral-arguments.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { courtFilterGuidance, normalizeCourtFilter } from '@/services/courtlistener/court-names.js';
import { getCourtListenerService } from '@/services/courtlistener/courtlistener-service.js';
import { findInvalidDates, ISO_DATE_HINT } from '@/services/courtlistener/dates.js';
import {
  formatPageSizing,
  PageSizing,
  pageSizing,
} from '@/services/courtlistener/page-metadata.js';
import { escapeText, readableText, unhighlight } from '@/services/courtlistener/readable-text.js';
import { toStorageUrl } from '@/services/courtlistener/uri.js';

export const searchOralArgumentsTool = tool('courtlistener_search_oral_arguments', {
  title: 'Search Oral Arguments',
  description:
    "Search appellate oral argument audio recordings — the largest public collection of oral argument audio. Returns recording metadata with two direct MP3 links per result (download_url at the originating court, local_path for CourtListener's durable copy), panel judge IDs, and transcript snippets where available. Panel judge IDs can be passed to courtlistener_get_judge for biographical context.",
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
  inputAliases: { query: 'q', limit: 'page_size' },

  input: z.object({
    q: z
      .string()
      .trim()
      .optional()
      .describe(
        'Query terms matched against case name and transcribed argument text. Optional when at least one filter (court, argued_after, argued_before) is set — omit q or pass "*" for a filter-only search.',
      ),
    court: z
      .string()
      .optional()
      .describe(
        'Filter by one court ID or a space-separated list (e.g., "scotus ca9"). Find IDs with courtlistener_lookup_courts.',
      ),
    argued_after: z
      .string()
      .optional()
      .describe(
        'Earliest date the case was argued (ISO 8601) — filters by argument date, not publication date.',
      ),
    argued_before: z.string().optional().describe('Latest date the case was argued (ISO 8601).'),
    page_size: z
      .number()
      .int()
      .min(1)
      .optional()
      .default(20)
      .describe(
        'Positive requested page size (default 20), bounded to 20. Upstream search has a 20-row minimum; empty and final pages can be smaller. Full pages and continuation are preserved; page_sizing reports actual sizes.',
      ),
    cursor: z
      .string()
      .optional()
      .describe("Pagination cursor from a previous response's next_cursor field."),
  }),

  output: z.object({
    page_sizing: PageSizing.optional(),
    results: z
      .array(
        z
          .object({
            audio_id: z.number().describe('Audio recording ID.'),
            case_name: z.string().describe('Case name.'),
            court: z.string().describe('Court display name.'),
            court_id: z.string().describe('Court identifier.'),
            date_argued: z
              .string()
              .nullable()
              .describe('Date the case was argued; null if not recorded.'),
            docket_id: z.number().describe('Associated docket ID.'),
            docket_number: z.string().describe('Docket number.'),
            judges: z.string().describe('Judge names on the panel.'),
            panel_ids: z
              .array(z.number())
              .describe('Person IDs of panel judges — pass to courtlistener_get_judge.'),
            duration_seconds: z.number().describe('Recording duration in seconds.'),
            download_url: z
              .string()
              .nullable()
              .describe(
                "MP3 URL at the originating court; null if not recorded. Often plain HTTP and prone to rot as courts reorganize — prefer local_path, CourtListener's durable copy.",
              ),
            local_path: z
              .string()
              .nullable()
              .describe(
                'CourtListener-hosted copy of the recording (https://storage.courtlistener.com/...); null if not stored.',
              ),
            snippet: z
              .string()
              .describe(
                'Transcript excerpt with query context when available; empty string when upstream supplies none.',
              ),
          })
          .describe('Oral argument recording.'),
      )
      .describe('Matching oral argument recordings.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Pagination cursor for the next page; null when no more results.'),
  }),

  // Agent-facing context: total match count and recovery hint on empty pages.
  enrichment: {
    totalCount: z.number().describe('Total matching oral argument recordings.'),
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
      when: 'argued_after or argued_before is not a valid ISO 8601 calendar date.',
      recovery: 'Pass each date filter as a real YYYY-MM-DD calendar date, for example 2020-01-01.',
    },
  ],

  async handler(input, ctx) {
    ctx.log.info('courtlistener_search_oral_arguments', { q: input.q, court: input.court });

    // Guard before the service call: both rejections would otherwise spend one of the
    // free tier's published 125 daily requests (actual limits vary by token tier) on
    // input that cannot return useful data.
    const normalizedCourt = normalizeCourtFilter(input.court);
    if (input.q !== undefined && !input.q) {
      throw ctx.fail('empty_query', 'The q parameter is empty or whitespace-only.');
    }
    const hasFilter = Boolean(
      normalizedCourt || input.argued_after?.trim() || input.argued_before?.trim(),
    );
    if (input.q === undefined && !hasFilter) {
      throw ctx.fail(
        'empty_query',
        'Provide search terms in q, or omit q with at least one non-empty filter (court, argued_after, or argued_before).',
      );
    }
    const effectiveQuery = input.q ?? '*';

    const invalidDates = findInvalidDates({
      argued_after: input.argued_after,
      argued_before: input.argued_before,
    });
    if (invalidDates.length > 0) {
      throw ctx.fail(
        'invalid_date',
        `Invalid date filter: ${invalidDates.join(', ')}. ${ISO_DATE_HINT}`,
      );
    }

    const svc = getCourtListenerService();

    const data = await svc.searchOralArguments(
      {
        q: effectiveQuery,
        court: input.court,
        argued_after: input.argued_after,
        argued_before: input.argued_before,
        page_size: Math.min(input.page_size, 20),
        cursor: input.cursor,
      },
      ctx,
    );

    const results = data.results.map((r) => ({
      audio_id: r.id,
      case_name: unhighlight(r.caseName ?? ''),
      court: r.court ?? '',
      court_id: r.court_id ?? '',
      date_argued: r.dateArgued ?? null,
      docket_id: r.docket_id ?? 0,
      docket_number: unhighlight(r.docketNumber ?? ''),
      judges: unhighlight(r.judge ?? ''),
      panel_ids: r.panel_ids ?? [],
      duration_seconds: r.duration ?? 0,
      download_url: r.download_url ?? null,
      // Upstream serves local_path as a bare relative path — resolve it to a fetchable URL.
      local_path: toStorageUrl(r.local_path ?? null),
      snippet: readableText(r.snippet ?? ''),
    }));

    ctx.log.info('courtlistener_search_oral_arguments complete', {
      total: data.total,
      returned: results.length,
    });

    ctx.enrich.total(data.total);
    if (results.length === 0) {
      const filters: string[] = [];
      if (normalizedCourt) filters.push(`court="${normalizedCourt}"`);
      if (input.argued_after) filters.push(`argued_after=${input.argued_after}`);
      if (input.argued_before) filters.push(`argued_before=${input.argued_before}`);
      const filterHint = filters.length > 0 ? ` with filters: ${filters.join(', ')}` : '';
      const target =
        input.q !== undefined ? `"${input.q}"${filterHint}` : `filters: ${filters.join(', ')}`;
      ctx.enrich.notice(
        `No oral argument recordings matched ${target}. Try broadening date range or court filters.${courtFilterGuidance(input.court)}`,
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
      `## CourtListener Oral Arguments`,
      formatPageSizing(result.page_sizing),
      `**Returned:** ${result.results.length}`,
    ];

    if (result.results.length === 0) {
      lines.push('\n> No oral argument recordings matched the query.');
    }

    for (const r of result.results) {
      const durationMin = Math.floor(r.duration_seconds / 60);
      const durationSec = r.duration_seconds % 60;
      lines.push(`\n### ${r.case_name}`);
      lines.push(
        `**Audio ID:** ${r.audio_id} | **Court:** ${r.court} (${r.court_id}) | **Argued:** ${r.date_argued ?? 'Unknown'}`,
      );
      lines.push(
        `**Docket:** ${r.docket_number} (ID: ${r.docket_id}) | **Duration:** ${durationMin}m ${durationSec}s (${r.duration_seconds}s)`,
      );
      if (r.judges) lines.push(`**Judges:** ${r.judges}`);
      if (r.panel_ids.length > 0) lines.push(`**Panel IDs:** ${r.panel_ids.join(', ')}`);
      if (r.download_url) lines.push(`**Court copy (download_url):** ${r.download_url}`);
      if (r.local_path) lines.push(`**CourtListener copy (local_path):** ${r.local_path}`);
      if (r.snippet) lines.push(`*${escapeText(r.snippet)}*`);
    }

    if (result.next_cursor) {
      lines.push(`\n**Next page cursor:** \`${result.next_cursor}\``);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
