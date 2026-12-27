/**
 * @fileoverview Tests for the search-dockets tool.
 * @module tests/tools/search-dockets.tool.test
 */

import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchDocketsTool } from '@/mcp-server/tools/definitions/search-dockets.tool.js';
import type { CourtListenerService } from '@/services/courtlistener/courtlistener-service.js';
import * as svcModule from '@/services/courtlistener/courtlistener-service.js';
import { captureError } from '../helpers/capture-error.js';

const mockSvc = {
  searchDockets: vi.fn(),
} as unknown as CourtListenerService;

beforeEach(() => {
  vi.spyOn(svcModule, 'getCourtListenerService').mockReturnValue(mockSvc);
  vi.clearAllMocks();
});

/**
 * Keys mirror a captured `/search/?type=r` v4 response — `party`/`attorney`/`firm`
 * (not `party_name`), `recap_documents[].entry_date_filed` (not `date_filed`), and
 * no `document_count` anywhere in the payload. Fixtures written against the old
 * type names were exactly why the suite stayed green while the fields were dead.
 */
const baseDocketResult = {
  total: 1,
  results: [
    {
      docket_id: 8000,
      caseName: 'Apple Inc. v. Samsung Electronics',
      case_name_full: 'Apple Inc. v. Samsung Electronics Co., Ltd.',
      court: 'Northern District of California',
      court_id: 'cand',
      dateFiled: '2011-04-15',
      dateTerminated: '2018-06-27',
      docketNumber: '11-cv-01846',
      pacer_case_id: 'pacer123',
      assignedTo: 'Judge Koh',
      assigned_to_id: 2766,
      referredTo: 'Judge Grewal',
      cause: 'Patent Infringement',
      juryDemand: 'Both',
      suitNature: 'Patent',
      jurisdictionType: 'Federal Question',
      party: ['Apple Inc.', 'Samsung Electronics'],
      attorney: ['Diane Cafferata Hutnyan', 'Lara Sue Garner'],
      firm: ['Quinn Emanuel Urquhart & Sullivan LLP'],
      recap_documents: [
        {
          id: 90000,
          description: '',
          short_description: 'Complaint',
          document_number: 1,
          document_type: 'PACER Document',
          entry_date_filed: '2011-04-15',
          entry_number: 1,
          filepath_local: 'recap/gov.uscourts.cand.239768/gov.uscourts.cand.239768.1.0.pdf',
          is_available: true,
          page_count: 38,
        },
      ],
    },
  ],
  nextCursor: null,
};

describe('searchDocketsTool', () => {
  it('returns mapped docket summaries and enriches total for valid input', async () => {
    mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
    const ctx = createMockContext({ errors: searchDocketsTool.errors });
    const input = searchDocketsTool.input.parse({ q: 'Apple Samsung patent' });
    const result = await searchDocketsTool.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      docket_id: 8000,
      case_name: 'Apple Inc. v. Samsung Electronics',
      court_id: 'cand',
      jury_demand: 'Both',
      assigned_to_id: 2766,
      referred_to_id: null,
      sample_documents: [{ description: '', short_description: 'Complaint' }],
    });
    expect(result.results[0]!.party_count).toBe(2);
    expect(result.results[0]).not.toHaveProperty('parties');
    expect(result.results[0]!.sample_documents).toHaveLength(1);
    expect(result.coverage_note).toBeTruthy();

    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  // #42 — parties, document_count, and per-document date_filed were mapped from key
  // names the v4 RECAP search response does not use, so each was dead on every call.
  describe('v4 response key mapping (#42)', () => {
    it('reads parties from `party`, not the `party_name` input filter', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({
        q: 'Apple Samsung patent',
        include: ['parties'],
      });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]!.parties).toEqual(['Apple Inc.', 'Samsung Electronics']);
      expect(result.results[0]!.parties).not.toEqual([]);
    });

    it('reads a sample document date from `entry_date_filed`', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'Apple Samsung patent' });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]!.sample_documents[0]!.date_filed).toBe('2011-04-15');
    });

    it('drops document_count — no v4 field backs it, and 0 read as a real total', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'Apple Samsung patent' });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]).not.toHaveProperty('document_count');
      expect(searchDocketsTool.output.shape.results.element.shape).not.toHaveProperty(
        'document_count',
      );
    });

    it('surfaces attorneys, firms, and the remaining adjacent docket fields', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({
        q: 'Apple Samsung patent',
        include: ['attorneys', 'firms'],
      });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]).toMatchObject({
        attorneys: ['Diane Cafferata Hutnyan', 'Lara Sue Garner'],
        firms: ['Quinn Emanuel Urquhart & Sullivan LLP'],
        case_name_full: 'Apple Inc. v. Samsung Electronics Co., Ltd.',
        suit_nature: 'Patent',
        jurisdiction_type: 'Federal Question',
        referred_to: 'Judge Grewal',
      });
      expect(result.results[0]!.sample_documents[0]).toMatchObject({
        entry_number: 1,
        page_count: 38,
        document_type: 'PACER Document',
      });
    });

    it('resolves a sample document filepath_local to a storage URL', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'Apple Samsung patent' });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]!.sample_documents[0]!.filepath_local).toBe(
        'https://storage.courtlistener.com/recap/gov.uscourts.cand.239768/gov.uscourts.cand.239768.1.0.pdf',
      );
    });

    it('tolerates a sparse docket with none of the optional fields', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue({
        total: 1,
        results: [
          {
            docket_id: 8001,
            caseName: 'Sparse Docket',
            court: 'District Court',
            court_id: 'dnd',
            dateFiled: '2020-01-01',
            dateTerminated: null,
            docketNumber: '20-cv-1',
            pacer_case_id: null,
            assignedTo: null,
            cause: '',
            juryDemand: '',
          },
        ],
        nextCursor: null,
      });
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'sparse' });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results[0]).toMatchObject({
        party_count: null,
        attorney_count: null,
        firm_count: null,
        case_name_full: '',
        suit_nature: '',
        jurisdiction_type: '',
        referred_to: null,
        sample_documents: [],
      });
      // Schema conformance is the real assertion — a missing optional must not throw.
      expect(() => searchDocketsTool.output.parse(result)).not.toThrow();
    });
  });

  it('passes optional filters to service', async () => {
    mockSvc.searchDockets = vi.fn().mockResolvedValue({ total: 0, results: [], nextCursor: null });
    const ctx = createMockContext({ errors: searchDocketsTool.errors });
    const input = searchDocketsTool.input.parse({
      q: 'test',
      court: 'deb',
      party_name: 'Acme Corp',
    });
    await searchDocketsTool.handler(input, ctx);
    expect(mockSvc.searchDockets).toHaveBeenCalledWith(
      expect.objectContaining({ court: 'deb', party_name: 'Acme Corp' }),
      ctx,
    );
  });

  it('caps sample_documents at 3', async () => {
    const manyDocs = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      description: `Doc ${i + 1}`,
      document_number: i + 1,
      document_type: 'PACER Document',
      entry_date_filed: '2020-01-01',
      entry_number: i + 1,
      filepath_local: null,
      is_available: true,
      page_count: null,
    }));
    mockSvc.searchDockets = vi.fn().mockResolvedValue({
      total: 1,
      results: [{ ...baseDocketResult.results[0], recap_documents: manyDocs }],
      nextCursor: null,
    });
    const ctx = createMockContext({ errors: searchDocketsTool.errors });
    const input = searchDocketsTool.input.parse({ q: 'test' });
    const result = await searchDocketsTool.handler(input, ctx);
    expect(result.results[0]!.sample_documents).toHaveLength(3);
  });

  it('enriches notice on empty results', async () => {
    mockSvc.searchDockets = vi.fn().mockResolvedValue({ total: 0, results: [], nextCursor: null });
    const ctx = createMockContext({ errors: searchDocketsTool.errors });
    const input = searchDocketsTool.input.parse({ q: 'obscure case xyz', court: 'deb' });
    const result = await searchDocketsTool.handler(input, ctx);

    expect(result.results).toHaveLength(0);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('obscure case xyz');
  });

  it('throws when service throws', async () => {
    mockSvc.searchDockets = vi.fn().mockRejectedValue(new Error('rate limit'));
    const ctx = createMockContext({ errors: searchDocketsTool.errors });
    const input = searchDocketsTool.input.parse({ q: 'test' });
    await expect(searchDocketsTool.handler(input, ctx)).rejects.toThrow();
  });

  // #39 — a whitespace-only q previously reached CourtListener and returned
  // unrelated dockets while spending one of the 125 daily requests.
  describe('empty query (#39)', () => {
    it('trims q to empty and rejects without calling the service', async () => {
      mockSvc.searchDockets = vi.fn();
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: '   ' });
      expect(input.q).toBe('');

      const err = await captureError(() => searchDocketsTool.handler(input, ctx));
      expect(err).toMatchObject({ data: { reason: 'empty_query' } });
      expect(err.message).toContain('q');
      expect(mockSvc.searchDockets).not.toHaveBeenCalled();
    });

    it('trims incidental padding from an otherwise-valid q', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: '  Apple Inc  ' });
      await searchDocketsTool.handler(input, ctx);
      expect(mockSvc.searchDockets).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'Apple Inc' }),
        ctx,
      );
    });

    it('rejects explicit empty q even when party_name is provided (#39/#111)', async () => {
      mockSvc.searchDockets = vi.fn();
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: '', party_name: 'Purdue Pharma' });
      await expect(searchDocketsTool.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'empty_query' },
      });
      expect(mockSvc.searchDockets).not.toHaveBeenCalled();
    });
  });

  describe('filter-only search without q (#111)', () => {
    it('synthesizes q="*" and trims party_name when q is omitted', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ party_name: '  Purdue Pharma  ' });
      const result = await searchDocketsTool.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(mockSvc.searchDockets).toHaveBeenCalledWith(
        expect.objectContaining({ q: '*', party_name: 'Purdue Pharma' }),
        ctx,
      );
    });

    it('omits whitespace-only party_name when q is supplied', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'Purdue', party_name: '   ' });
      await searchDocketsTool.handler(input, ctx);

      expect(mockSvc.searchDockets).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'Purdue', party_name: undefined }),
        ctx,
      );
    });

    it('formats empty filter-only notice cleanly without undefined or "*"', async () => {
      mockSvc.searchDockets = vi
        .fn()
        .mockResolvedValue({ total: 0, results: [], nextCursor: null });
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ party_name: 'Purdue Pharma', court: 'NYSB' });
      await searchDocketsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toContain('court="nysb"');
      expect(enrichment.notice).toContain('party="Purdue Pharma"');
      expect(enrichment.notice).not.toContain('undefined');
      expect(enrichment.notice).not.toContain('*');
    });

    it('rejects omitted q when filters are absent or blank', async () => {
      mockSvc.searchDockets = vi.fn();
      for (const raw of [{}, { party_name: '   ' }, { court: ',,,' }, { include: ['parties'] }]) {
        const ctx = createMockContext({ errors: searchDocketsTool.errors });
        const input = searchDocketsTool.input.parse(raw);
        await expect(searchDocketsTool.handler(input, ctx)).rejects.toMatchObject({
          data: { reason: 'empty_query' },
        });
      }
      expect(mockSvc.searchDockets).not.toHaveBeenCalled();
    });
  });

  // #40 — malformed dates reached the /search/ endpoint and returned an opaque 400.
  describe('invalid date filters (#40)', () => {
    for (const bad of ['banana', '2020-13-45', '2020-02-31']) {
      it(`rejects filed_after="${bad}" without calling the service`, async () => {
        mockSvc.searchDockets = vi.fn();
        const ctx = createMockContext({ errors: searchDocketsTool.errors });
        const input = searchDocketsTool.input.parse({ q: 'patent', filed_after: bad });

        const err = await captureError(() => searchDocketsTool.handler(input, ctx));
        expect(err).toMatchObject({ data: { reason: 'invalid_date' } });
        expect(err.message).toContain('filed_after');
        expect(err.message).toContain('YYYY-MM-DD');
        expect(mockSvc.searchDockets).not.toHaveBeenCalled();
      });
    }

    it('rejects a malformed filed_before without calling the service', async () => {
      mockSvc.searchDockets = vi.fn();
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'patent', filed_before: '2021-02-29' });

      const err = await captureError(() => searchDocketsTool.handler(input, ctx));
      expect(err).toMatchObject({ data: { reason: 'invalid_date' } });
      expect(err.message).toContain('filed_before');
      expect(mockSvc.searchDockets).not.toHaveBeenCalled();
    });

    it('lets valid calendar dates through to the service', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue(baseDocketResult);
      const ctx = createMockContext({ errors: searchDocketsTool.errors });
      const input = searchDocketsTool.input.parse({ q: 'patent', filed_after: '2020-02-29' });
      await searchDocketsTool.handler(input, ctx);
      expect(mockSvc.searchDockets).toHaveBeenCalledWith(
        expect.objectContaining({ filed_after: '2020-02-29' }),
        ctx,
      );
    });
  });

  it('formats output with all required fields', () => {
    const output = searchDocketsTool.output.parse({
      results: [
        {
          docket_id: 8000,
          case_name: 'Apple v. Samsung',
          case_name_full: 'Apple Inc. v. Samsung Electronics Co., Ltd.',
          court: 'N.D. Cal.',
          court_id: 'cand',
          date_filed: '2011-04-15',
          date_terminated: '2018-06-27',
          docket_number: '11-cv-01846',
          pacer_case_id: 'pacer123',
          assigned_to: 'Judge Koh',
          assigned_to_id: 2766,
          referred_to: 'Judge Grewal',
          referred_to_id: null,
          cause: 'Patent Infringement',
          jury_demand: 'Both',
          suit_nature: 'Patent',
          jurisdiction_type: 'Federal Question',
          party_count: 2,
          attorney_count: 1,
          firm_count: 1,
          parties: ['Apple Inc.', 'Samsung'],
          attorneys: ['Diane Cafferata Hutnyan'],
          firms: ['Quinn Emanuel Urquhart & Sullivan LLP'],
          sample_documents: [
            {
              id: 90000,
              uid: null,
              description: 'Complaint',
              short_description: 'Initial filing',
              date_filed: '2011-04-15',
              document_number: 1,
              entry_number: 1,
              document_type: 'PACER Document',
              page_count: 38,
              filepath_local: 'https://storage.courtlistener.com/recap/doc.pdf',
              is_available: true,
            },
          ],
        },
      ],
      next_cursor: null,
      coverage_note: 'RECAP coverage is partial.',
    });
    const blocks = searchDocketsTool.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('8000');
    expect(text).toContain('Apple v. Samsung');
    // jury_demand must be rendered
    expect(text).toContain('Both');
    // sample_documents[].id must be rendered
    expect(text).toContain('90000');
    // #42 — the fields that were dead or dropped must reach content[] too
    expect(text).toContain('Diane Cafferata Hutnyan');
    expect(text).toContain('Quinn Emanuel Urquhart & Sullivan LLP');
    expect(text).toContain('Patent');
    expect(text).toContain('Federal Question');
    expect(text).toContain('Judge Grewal');
    expect(text).toContain('Assigned judge person ID:** 2766');
    expect(text).toContain('Referred judge person ID:** null');
    expect(text).toContain('Short description: Initial filing');
    expect(text).toContain('https://storage.courtlistener.com/recap/doc.pdf');
    expect(text).toContain('38pp');
    // the fabricated "**Documents:** 0" line is gone
    expect(text).not.toContain('**Documents:**');
  });

  // #109 — Supreme Court and other non-PACER search rows carry id: null and a
  // source-prefixed uid; previously one SCOTUS row failed output validation for
  // the entire page.
  describe('Supreme Court and non-PACER sample documents (#109)', () => {
    it('validates a mixed PACER and Supreme Court page through runToolContract without dropping rows', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue({
        total: 26086,
        results: [
          {
            docket_id: 68276857,
            caseName: 'MITCHELL v. RITE AID',
            case_name_full: '',
            court: 'District Court, E.D. Pennsylvania',
            court_id: 'paed',
            dateFiled: '2024-02-20',
            dateTerminated: '2024-04-19',
            docketNumber: '2:24-cv-00774',
            pacer_case_id: '619212',
            assignedTo: 'MIA ROBERTS PEREZ',
            assigned_to_id: null,
            referredTo: null,
            referred_to_id: null,
            cause: '42:1983 Civil Rights Act',
            juryDemand: 'None',
            suitNature: '440 Civil Rights: Other',
            jurisdictionType: 'Federal Question',
            party: ['NJ POLICE DEPARTMENT', 'RITE AID', 'PAUL F. MITCHELL'],
            attorney: ['PAUL F. MITCHELL'],
            firm: ['Paul F. Mitchell'],
            recap_documents: [
              {
                id: 386949276,
                uid: null,
                description: 'COMPLAINT against NJ POLICE DEPARTMENT, RITE AID',
                short_description: 'Complaint',
                document_number: 1,
                document_type: 'PACER Document',
                entry_date_filed: '2024-02-20',
                entry_number: 1,
                filepath_local: null,
                is_available: false,
                page_count: null,
              },
            ],
          },
          {
            docket_id: 66644635,
            caseName:
              'Christopher Stevens v. Rite Aid Corporation, dba Rite Aid Pharmacy, aka Eckerd Corporation, dba Rite Aid',
            case_name_full:
              'Christopher STEVENS v. RITE AID CORPORATION, dba Rite Aid Pharmacy, aka Eckerd Corporation, dba Rite Aid.',
            court: 'Supreme Court of the United States',
            court_id: 'scotus',
            dateFiled: '2017-08-11',
            dateTerminated: null,
            docketNumber: '17-227',
            pacer_case_id: '',
            assignedTo: null,
            assigned_to_id: null,
            referredTo: null,
            referred_to_id: null,
            cause: '',
            juryDemand: '',
            suitNature: '',
            jurisdictionType: '',
            party: ['Rite Aid Corporation, et al.', 'Christopher Stevens'],
            attorney: ['Alan J. Pierce', 'Allyson Ho'],
            firm: ['Morgan Lewis & Bockius LLP'],
            recap_documents: [
              {
                id: null,
                uid: 'scotus_873210',
                description:
                  'Waiver of right of respondents Rite Aid Corporation, et al. to respond filed.',
                short_description: '',
                document_number: null,
                document_type: null,
                entry_date_filed: '2017-08-16',
                entry_number: null,
                filepath_local: null,
                is_available: false,
                page_count: null,
              },
            ],
          },
        ],
        nextCursor: null,
      });

      const contract = await runToolContract(searchDocketsTool, { q: 'Rite Aid' });
      expect(contract.isError).not.toBe(true);
      const parsed = searchDocketsTool.output.parse(contract.structuredContent);
      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0]!.sample_documents[0]).toMatchObject({
        id: 386949276,
        uid: null,
        is_available: false,
      });
      expect(parsed.results[1]!.sample_documents[0]).toMatchObject({
        id: null,
        uid: 'scotus_873210',
        document_type: '',
        document_number: null,
        entry_number: null,
        is_available: false,
      });

      const text = (contract.content[0] as { text: string }).text;
      // PACER unavailable row keeps [requires PACER] and renders both id and null uid.
      expect(text).toContain('ID 386949276 | UID null #1 entry #1:');
      expect(text).toContain('[PACER Document] [requires PACER]');
      // SCOTUS unavailable row renders null id, uid, and [unavailable] (not [requires PACER]).
      expect(text).toContain('ID null | UID scotus_873210 #N/A:');
      expect(text).toContain(
        'Waiver of right of respondents Rite Aid Corporation, et al. to respond filed. (2017-08-16) [unavailable]',
      );
    });

    it('preserves stored Supreme Court filing metadata and arbitrary non-scotus uid prefixes', async () => {
      mockSvc.searchDockets = vi.fn().mockResolvedValue({
        total: 2,
        results: [
          {
            docket_id: 75570286,
            caseName: 'Patricia Adams, et al. v. The Medical Protective Company, et al.',
            case_name_full: '',
            court: 'Supreme Court of the United States',
            court_id: 'scotus',
            dateFiled: '2026-12-21',
            dateTerminated: null,
            docketNumber: '26-100',
            pacer_case_id: '',
            assignedTo: null,
            assigned_to_id: null,
            referredTo: null,
            referred_to_id: null,
            cause: '',
            juryDemand: '',
            suitNature: '',
            jurisdictionType: '',
            party: ['Patricia Adams'],
            attorney: ['Robert A. Winter, Jr.'],
            firm: [],
            recap_documents: [
              {
                id: null,
                uid: 'scotus_1257911',
                description:
                  'Petition for a writ of certiorari filed. (Response due January 22, 2027)',
                short_description: 'Petition',
                document_number: 438282,
                document_type: null,
                entry_date_filed: '2026-12-21',
                entry_number: 438282,
                filepath_local:
                  'recap/gov.uscourts.scotus.75570286/gov.uscourts.scotus.75570286.2026-12-21.438282.1.pdf',
                is_available: true,
                page_count: 38,
              },
            ],
          },
          {
            docket_id: 99000001,
            caseName: 'Example Non-PACER Docket',
            case_name_full: '',
            court: 'Example Non-PACER Court',
            court_id: 'tx',
            dateFiled: '2026-01-05',
            dateTerminated: null,
            docketNumber: '26-0001',
            pacer_case_id: '',
            assignedTo: null,
            assigned_to_id: null,
            referredTo: null,
            referred_to_id: null,
            cause: '',
            juryDemand: '',
            suitNature: '',
            jurisdictionType: '',
            recap_documents: [
              {
                id: null,
                uid: 'txapp_55120',
                description: 'Brief of Appellant',
                short_description: 'Brief',
                document_number: 2,
                document_type: null,
                entry_date_filed: '2026-01-06',
                entry_number: 2,
                filepath_local: null,
                is_available: false,
                page_count: 14,
              },
            ],
          },
        ],
        nextCursor: null,
      });

      const contract = await runToolContract(searchDocketsTool, { q: '*', court: 'scotus' });
      expect(contract.isError).not.toBe(true);
      const parsed = searchDocketsTool.output.parse(contract.structuredContent);

      expect(parsed.results[0]!.sample_documents[0]).toEqual({
        id: null,
        uid: 'scotus_1257911',
        description: 'Petition for a writ of certiorari filed. (Response due January 22, 2027)',
        short_description: 'Petition',
        date_filed: '2026-12-21',
        document_number: 438282,
        entry_number: 438282,
        document_type: '',
        page_count: 38,
        filepath_local:
          'https://storage.courtlistener.com/recap/gov.uscourts.scotus.75570286/gov.uscourts.scotus.75570286.2026-12-21.438282.1.pdf',
        is_available: true,
      });
      expect(parsed.results[1]!.sample_documents[0]).toMatchObject({
        id: null,
        uid: 'txapp_55120',
        is_available: false,
      });

      const text = (contract.content[0] as { text: string }).text;
      expect(text).toContain('ID null | UID scotus_1257911 #438282 entry #438282:');
      expect(text).toContain('38pp [available]');
      expect(text).toContain(
        'https://storage.courtlistener.com/recap/gov.uscourts.scotus.75570286/gov.uscourts.scotus.75570286.2026-12-21.438282.1.pdf',
      );
      expect(text).toContain('ID null | UID txapp_55120 #2 entry #2:');
      expect(text).toContain('14pp [unavailable]');
    });

    it('renders both id and uid independently when both are populated (format-parity)', () => {
      const output = searchDocketsTool.output.parse({
        results: [
          {
            docket_id: 1,
            case_name: 'Synthetic Parity Case',
            case_name_full: '',
            court: 'Test Court',
            court_id: 'cand',
            date_filed: '2026-01-01',
            date_terminated: null,
            docket_number: '1',
            pacer_case_id: null,
            assigned_to: null,
            assigned_to_id: null,
            referred_to: null,
            referred_to_id: null,
            cause: '',
            jury_demand: '',
            suit_nature: '',
            jurisdiction_type: '',
            party_count: 0,
            attorney_count: 0,
            firm_count: 0,
            sample_documents: [
              {
                id: 777,
                uid: 'custom_777',
                description: 'Filing',
                short_description: null,
                date_filed: '2026-01-01',
                document_number: 1,
                entry_number: 1,
                document_type: '',
                page_count: 2,
                filepath_local: null,
                is_available: true,
              },
            ],
          },
        ],
        next_cursor: null,
        coverage_note: 'note',
      });
      const text = (searchDocketsTool.format!(output)[0] as { text: string }).text;
      expect(text).toContain('ID 777 | UID custom_777');
    });

    it('uses non-PACER-safe coverage_note and sample_documents descriptions', async () => {
      mockSvc.searchDockets = vi
        .fn()
        .mockResolvedValue({ total: 0, results: [], nextCursor: null });
      const res = await runToolContract(searchDocketsTool, { court: 'scotus' });
      expect(res.isError).not.toBe(true);
      const parsed = searchDocketsTool.output.parse(res.structuredContent);
      expect(parsed.coverage_note).toContain('Supreme Court');
      expect(parsed.coverage_note).toContain('non-PACER');
      const docShape =
        searchDocketsTool.output.shape.results.element.shape.sample_documents.element.shape;
      expect(docShape.filepath_local.description).toContain('CourtListener storage URL');
      expect(docShape.document_number.description).toContain('Supreme Court');
    });
  });
});
