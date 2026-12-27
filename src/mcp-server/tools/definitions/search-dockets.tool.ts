/**
 * @fileoverview Search RECAP federal court dockets via CourtListener.
 * @module mcp-server/tools/definitions/search-dockets.tool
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
import { toStorageUrl } from '@/services/courtlistener/uri.js';

const COVERAGE_NOTE =
  'RECAP and Supreme Court coverage is partial. Unavailable PACER documents (is_available=false with a numeric id) require a PACER account or CourtListener RECAP filing; unavailable non-PACER rows have no stored file — fetching unavailable PDFs is not exposed by this server.';

export const searchDocketsTool = tool('courtlistener_search_dockets', {
  title: 'Search Federal Court Dockets',
  description:
    'Search RECAP federal court dockets by case name, docket number, party, attorney, court, or filing date. Returns docket metadata, indexed roster counts, and up to three sample filings per docket. Select roster names with include or use courtlistener_get_parties for docket-scoped detail. RECAP coverage varies by court and date.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: false },
  inputAliases: { query: 'q', limit: 'page_size' },

  input: z.object({
    q: z
      .string()
      .trim()
      .optional()
      .describe(
        'Query terms matched against case name, docket number, party names, and attorney names. Optional when at least one filter (court, party_name, filed_after, filed_before) is set — omit q or pass "*" for a filter-only search.',
      ),
    court: z
      .string()
      .optional()
      .describe(
        'Filter by one federal court ID or a space-separated list (e.g., "cand cacd"). Find IDs with courtlistener_lookup_courts.',
      ),
    party_name: z
      .string()
      .trim()
      .optional()
      .describe(
        'Filter to dockets listing a specific party by name — can be used without q or combined (AND) with q. More precise than including party names in q when the party name is known.',
      ),
    filed_after: z.string().optional().describe('Earliest case filing date (ISO 8601).'),
    filed_before: z.string().optional().describe('Latest case filing date (ISO 8601).'),
    include: z
      .array(z.enum(['parties', 'attorneys', 'firms']))
      .optional()
      .describe('Select which indexed name arrays to include. Omit for counts only.'),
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
            docket_id: z
              .number()
              .describe('Docket ID — pass to courtlistener_get_docket for full entry list.'),
            case_name: z.string().describe('Case name.'),
            case_name_full: z
              .string()
              .describe('Full case name with all parties; empty string when not recorded.'),
            court: z.string().describe('Court display name.'),
            court_id: z.string().describe('Court identifier.'),
            date_filed: z.string().describe('Date the case was filed.'),
            date_terminated: z
              .string()
              .nullable()
              .describe('Date the case was terminated; null if still active.'),
            docket_number: z.string().describe('Docket number.'),
            pacer_case_id: z
              .string()
              .nullable()
              .describe('PACER case ID; null if not available in RECAP.'),
            assigned_to: z
              .string()
              .nullable()
              .describe('Assigned judge name; null if not recorded.'),
            assigned_to_id: z
              .number()
              .nullable()
              .describe(
                'Assigned judge person ID for courtlistener_get_judge or courtlistener_search_financial_disclosures; null if absent.',
              ),
            referred_to: z
              .string()
              .nullable()
              .describe('Referred magistrate judge name; null if not recorded.'),
            referred_to_id: z
              .number()
              .nullable()
              .describe(
                'Referred judge person ID for courtlistener_get_judge or courtlistener_search_financial_disclosures; null if absent.',
              ),
            cause: z.string().describe('Legal cause of action.'),
            jury_demand: z.string().describe('Jury demand status.'),
            suit_nature: z
              .string()
              .describe(
                'Nature-of-suit label, usually prefixed with its PACER code (e.g. "830 Patent"); empty string when not recorded.',
              ),
            jurisdiction_type: z
              .string()
              .describe(
                'Basis of federal jurisdiction (e.g. "Federal Question"); empty string when not recorded.',
              ),
            party_count: z
              .number()
              .nullable()
              .describe('Indexed party name count, or null if the roster is absent.'),
            attorney_count: z
              .number()
              .nullable()
              .describe('Indexed attorney name count, or null if the roster is absent.'),
            firm_count: z
              .number()
              .nullable()
              .describe('Indexed firm name count, or null if the roster is absent.'),
            parties: z.array(z.string()).optional().describe('Indexed party names when requested.'),
            attorneys: z
              .array(z.string())
              .optional()
              .describe('Indexed attorney names when requested.'),
            firms: z.array(z.string()).optional().describe('Indexed firm names when requested.'),
            sample_documents: z
              .array(
                z
                  .object({
                    id: z
                      .number()
                      .nullable()
                      .describe(
                        'PACER document ID; null for Supreme Court and other non-PACER documents (use uid to distinguish them and courtlistener_get_docket to list selectable entries).',
                      ),
                    uid: z
                      .string()
                      .nullable()
                      .describe(
                        'Source-prefixed non-PACER document identifier (e.g. "scotus_1257911"); null for PACER documents.',
                      ),
                    description: z.string().describe('Document description or title.'),
                    short_description: z
                      .string()
                      .nullable()
                      .describe('Short filing label from CourtListener; null when absent.'),
                    date_filed: z
                      .string()
                      .describe(
                        'Date the parent docket entry was filed; empty string when not recorded.',
                      ),
                    document_number: z
                      .number()
                      .nullable()
                      .describe('Document number (PACER or Supreme Court); null if not assigned.'),
                    entry_number: z
                      .number()
                      .nullable()
                      .describe(
                        'Docket entry number this document belongs to; null if unnumbered.',
                      ),
                    document_type: z
                      .string()
                      .describe(
                        'Document classification (e.g. "PACER Document", "RECAP Document"); empty string when not recorded.',
                      ),
                    page_count: z.number().nullable().describe('Page count; null if not recorded.'),
                    filepath_local: z
                      .string()
                      .nullable()
                      .describe(
                        'Fully-qualified CourtListener storage URL (https://storage.courtlistener.com/...) for the document; null when no copy is stored.',
                      ),
                    is_available: z
                      .boolean()
                      .describe(
                        'True if a copy of the document is stored on CourtListener without requiring PACER.',
                      ),
                  })
                  .describe('Sample document entry.'),
              )
              .describe(
                "Up to 3 sample filings matched on this docket — a search excerpt, not the docket's full filing list. Call courtlistener_get_docket for every entry.",
              ),
          })
          .describe('Docket search result.'),
      )
      .describe('Matching docket records.'),
    next_cursor: z
      .string()
      .nullable()
      .describe('Pagination cursor for the next page; null when no more results.'),
    coverage_note: z.string().describe('Note about RECAP coverage limitations.'),
  }),

  // Agent-facing context: total match count and recovery hint on empty pages.
  enrichment: {
    totalCount: z
      .number()
      .describe('Matching dockets. CourtListener estimates the count for large result sets.'),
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
    ctx.log.info('courtlistener_search_dockets', { q: input.q, court: input.court });

    // Guard before the service call: both rejections would otherwise spend one of the
    // free tier's published 125 daily requests (actual limits vary by token tier) on
    // input that cannot return useful data.
    const normalizedCourt = normalizeCourtFilter(input.court);
    if (input.q !== undefined && !input.q) {
      throw ctx.fail('empty_query', 'The q parameter is empty or whitespace-only.');
    }
    const hasFilter = Boolean(
      normalizedCourt ||
        input.party_name ||
        input.filed_after?.trim() ||
        input.filed_before?.trim(),
    );
    if (input.q === undefined && !hasFilter) {
      throw ctx.fail(
        'empty_query',
        'Provide search terms in q, or omit q with at least one non-empty filter (court, party_name, filed_after, or filed_before).',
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

    const data = await svc.searchDockets(
      {
        q: effectiveQuery,
        court: input.court,
        party_name: input.party_name || undefined,
        filed_after: input.filed_after,
        filed_before: input.filed_before,
        page_size: Math.min(input.page_size, 20),
        cursor: input.cursor,
      },
      ctx,
    );

    const include = new Set(input.include);
    const results = data.results.map((r) => ({
      docket_id: r.docket_id,
      case_name: r.caseName ?? '',
      case_name_full: r.case_name_full ?? '',
      court: r.court ?? '',
      court_id: r.court_id ?? '',
      date_filed: r.dateFiled ?? '',
      date_terminated: r.dateTerminated ?? null,
      docket_number: r.docketNumber ?? '',
      pacer_case_id: r.pacer_case_id ?? null,
      assigned_to: r.assignedTo ?? null,
      assigned_to_id: r.assigned_to_id ?? null,
      referred_to: r.referredTo ?? null,
      referred_to_id: r.referred_to_id ?? null,
      cause: r.cause ?? '',
      jury_demand: r.juryDemand ?? '',
      suit_nature: r.suitNature ?? '',
      jurisdiction_type: r.jurisdictionType ?? '',
      party_count: r.party?.length ?? null,
      attorney_count: r.attorney?.length ?? null,
      firm_count: r.firm?.length ?? null,
      ...(include.has('parties') && { parties: r.party ?? [] }),
      ...(include.has('attorneys') && { attorneys: r.attorney ?? [] }),
      ...(include.has('firms') && { firms: r.firm ?? [] }),
      sample_documents: (r.recap_documents ?? []).slice(0, 3).map((d) => ({
        id: d.id ?? null,
        uid: d.uid ?? null,
        description: d.description ?? '',
        short_description: d.short_description ?? null,
        date_filed: d.entry_date_filed ?? '',
        document_number: d.document_number ?? null,
        entry_number: d.entry_number ?? null,
        document_type: d.document_type ?? '',
        page_count: d.page_count ?? null,
        filepath_local: toStorageUrl(d.filepath_local ?? null),
        is_available: d.is_available ?? false,
      })),
    }));

    ctx.log.info('courtlistener_search_dockets complete', {
      total: data.total,
      returned: results.length,
    });

    ctx.enrich.total(data.total);
    if (results.length === 0) {
      const filters: string[] = [];
      if (normalizedCourt) filters.push(`court="${normalizedCourt}"`);
      if (input.party_name) filters.push(`party="${input.party_name}"`);
      if (input.filed_after) filters.push(`filed_after=${input.filed_after}`);
      if (input.filed_before) filters.push(`filed_before=${input.filed_before}`);
      const filterHint = filters.length > 0 ? ` with filters: ${filters.join(', ')}` : '';
      const target =
        input.q !== undefined ? `"${input.q}"${filterHint}` : `filters: ${filters.join(', ')}`;
      ctx.enrich.notice(
        `No dockets matched ${target}. Try broadening filters or revising search terms.${courtFilterGuidance(input.court)}`,
      );
    }

    return {
      results,
      next_cursor: data.nextCursor,
      coverage_note: COVERAGE_NOTE,
      page_sizing: pageSizing(input.page_size, 20, results.length, 'minimum_20'),
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## CourtListener Docket Search`,
      formatPageSizing(result.page_sizing),
      `**Returned:** ${result.results.length}`,
      `\n> ${result.coverage_note}`,
    ];

    if (result.results.length === 0) {
      lines.push(
        '\n> No dockets matched the query. Try broadening filters or revising search terms.',
      );
    }

    for (const r of result.results) {
      lines.push(`\n### ${r.case_name}`);
      if (r.case_name_full && r.case_name_full !== r.case_name) {
        lines.push(`*${r.case_name_full}*`);
      }
      lines.push(`**Docket ID:** ${r.docket_id} | **Court:** ${r.court} (${r.court_id})`);
      lines.push(
        `**Docket #:** ${r.docket_number} | **Filed:** ${r.date_filed}${r.date_terminated ? ` | **Terminated:** ${r.date_terminated}` : ''}`,
      );
      if (r.assigned_to) lines.push(`**Judge:** ${r.assigned_to}`);
      if (r.referred_to) lines.push(`**Referred to:** ${r.referred_to}`);
      lines.push(`**Assigned judge person ID:** ${r.assigned_to_id ?? 'null'}`);
      lines.push(`**Referred judge person ID:** ${r.referred_to_id ?? 'null'}`);
      if (r.cause) lines.push(`**Cause:** ${r.cause}`);
      if (r.suit_nature) lines.push(`**Nature of suit:** ${r.suit_nature}`);
      if (r.jurisdiction_type) lines.push(`**Jurisdiction:** ${r.jurisdiction_type}`);
      if (r.jury_demand) lines.push(`**Jury demand:** ${r.jury_demand}`);
      lines.push(
        `**Indexed names:** ${r.party_count ?? 'unknown'} parties | ${r.attorney_count ?? 'unknown'} attorneys | ${r.firm_count ?? 'unknown'} firms`,
      );
      if (r.parties)
        lines.push(
          `**Parties:** ${r.parties.join(', ') || (r.party_count === null ? 'Roster unavailable' : 'None indexed')}`,
        );
      if (r.attorneys)
        lines.push(
          `**Attorneys:** ${r.attorneys.join(', ') || (r.attorney_count === null ? 'Roster unavailable' : 'None indexed')}`,
        );
      if (r.firms)
        lines.push(
          `**Firms:** ${r.firms.join(', ') || (r.firm_count === null ? 'Roster unavailable' : 'None indexed')}`,
        );
      if (r.pacer_case_id) lines.push(`**PACER ID:** ${r.pacer_case_id}`);

      if (r.sample_documents.length > 0) {
        lines.push('**Sample documents:**');
        for (const d of r.sample_documents) {
          const avail = d.is_available
            ? '[available]'
            : r.court_id === 'scotus' || d.id === null
              ? '[unavailable]'
              : '[requires PACER]';
          const entry = d.entry_number != null ? ` entry #${d.entry_number}` : '';
          const pages = d.page_count != null ? `, ${d.page_count}pp` : '';
          const type = d.document_type ? ` [${d.document_type}]` : '';
          lines.push(
            `  - ID ${d.id ?? 'null'} | UID ${d.uid ?? 'null'} #${d.document_number ?? 'N/A'}${entry}: ${d.description} (${d.date_filed})${pages}${type} ${avail}`,
          );
          lines.push(`    Short description: ${d.short_description ?? 'null'}`);
          if (d.filepath_local) lines.push(`    ${d.filepath_local}`);
        }
      }
    }

    if (result.next_cursor) {
      lines.push(`\n**Next page cursor:** \`${result.next_cursor}\``);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
