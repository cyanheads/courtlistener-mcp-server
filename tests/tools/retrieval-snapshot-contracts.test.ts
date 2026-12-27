/**
 * @fileoverview Upstream request costs and source timestamps on retrieval responses.
 * @module tests/tools/retrieval-snapshot-contracts.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createInMemoryStorage, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDocketTool } from '@/mcp-server/tools/definitions/get-docket.tool.js';
import { getFinancialDisclosureTool } from '@/mcp-server/tools/definitions/get-financial-disclosure.tool.js';
import { getOpinionTool } from '@/mcp-server/tools/definitions/get-opinion.tool.js';
import { getOralArgumentTool } from '@/mcp-server/tools/definitions/get-oral-argument.tool.js';
import {
  disposeCourtListenerService,
  initCourtListenerService,
} from '@/services/courtlistener/courtlistener-service.js';

const start = '2026-11-13T16:00:00.000Z';
const later = '2026-11-13T16:05:00.000Z';
const longText = 'A court record with details. '.repeat(1700);
const secondDocumentText = 'A separate exhibit from another filing. '.repeat(1700);
const paths: string[] = [];
let owner: number;
let text: string;
let scotusEntryOwner: string;
let scotusDocStatus: number;
let scotusTransientFailures: number;
let docket9CourtId: string;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(start) });
  paths.length = 0;
  owner = 9;
  text = longText;
  scotusEntryOwner = 'https://snapshot.invalid/api/rest/v4/scotus-docket-entries/879174/';
  scotusDocStatus = 200;
  scotusTransientFailures = 0;
  docket9CourtId = 'cand';
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    expect(url.origin).toBe('https://snapshot.invalid');
    const path = url.pathname.replace('/api/rest/v4', '');
    paths.push(path);
    switch (path) {
      case '/clusters/8/':
        return Response.json({ id: 8, docket_id: 9 });
      case '/opinions/':
        return Response.json({ results: [{ id: 10, plain_text: text }], next: null });
      case '/dockets/9/':
        return Response.json({ id: 9, court_id: docket9CourtId, docket_number: '22-100' });
      case '/docket-entries/':
        return Response.json({
          results: [
            {
              id: 11,
              docket: owner,
              recap_documents: [
                { id: 12, plain_text: text },
                { id: 16, plain_text: secondDocumentText },
              ],
            },
          ],
          count: 1,
          next: null,
        });
      case '/dockets/72483612/':
        return Response.json({
          id: 72483612,
          court_id: 'scotus',
          docket_number: '24-1132',
          case_name: 'Purdue Pharma L.P. v. Accord Healthcare, Inc.',
        });
      case '/scotus-docket-entries/':
        if (url.searchParams.get('docket') === '9') {
          return Response.json({
            results: [
              {
                id: 11,
                docket: owner,
                entry_number: null,
                date_filed: '2025-06-17',
                description: 'Flipped source entry',
                scotus_documents: [{ id: 12, plain_text: text }],
              },
            ],
            count: 1,
            next: null,
          });
        }
        return Response.json({
          results: [
            {
              id: 879174,
              docket: 'https://snapshot.invalid/api/rest/v4/dockets/72483612/',
              entry_number: 363400,
              date_filed: '2025-06-17',
              description: 'Reply filed.',
              scotus_documents: [
                {
                  id: 292018,
                  document_number: 363400,
                  attachment_number: 1,
                  description: 'Main Document',
                  is_available: true,
                  page_count: 17,
                  filepath_local: 'recap/gov.uscourts.scotus.72483612/doc1.pdf',
                  absolute_url: '/docket/72483612/363400/1/purdue/',
                },
                {
                  id: 292019,
                  document_number: 363400,
                  attachment_number: 2,
                  description: 'Proof of Service',
                  is_available: true,
                  page_count: 2,
                  filepath_local: 'recap/gov.uscourts.scotus.72483612/doc2.pdf',
                  absolute_url: '/docket/72483612/363400/2/purdue/',
                },
              ],
            },
          ],
          count: 1,
          next: null,
        });
      case '/scotus-documents/292018/':
        if (scotusTransientFailures > 0) {
          scotusTransientFailures--;
          return Response.json({ detail: 'Temporarily unavailable' }, { status: 503 });
        }
        if (scotusDocStatus !== 200) {
          return Response.json({ detail: 'Error' }, { status: scotusDocStatus });
        }
        return Response.json({
          id: 292018,
          docket_entry: scotusEntryOwner,
          document_number: 363400,
          attachment_number: 1,
          description: 'Main Document',
          is_available: true,
          page_count: 17,
          filepath_local: 'recap/gov.uscourts.scotus.72483612/doc1.pdf',
          absolute_url: '/docket/72483612/363400/1/purdue/',
          plain_text: text,
        });
      case '/scotus-documents/292019/':
        return Response.json({
          id: 292019,
          docket_entry: 'https://snapshot.invalid/api/rest/v4/scotus-docket-entries/879174/',
          document_number: 363400,
          attachment_number: 2,
          description: 'Proof of Service',
          is_available: true,
          page_count: 2,
          filepath_local: 'recap/gov.uscourts.scotus.72483612/doc2.pdf',
          absolute_url: '/docket/72483612/363400/2/purdue/',
          plain_text: secondDocumentText,
        });
      case '/audio/13/':
        return Response.json({ id: 13, stt_transcript: text });
      case '/financial-disclosures/14/':
        return Response.json({
          id: 14,
          investments: [],
          debts: [],
          positions: [{ id: 15, position: text }],
          reimbursements: [],
          non_investment_incomes: [],
          spouse_incomes: [],
          agreements: [],
          gifts: [],
        });
      default:
        throw new Error(`Unexpected fixture URL ${url.pathname}`);
    }
  });
  initCourtListenerService(
    {
      apiToken: 'snapshot-fixture',
      baseUrl: 'https://snapshot.invalid/api/rest/v4',
      mcpServerVersion: '0.0.0-test',
      rateLimitPerMinute: 1000,
      rateLimitPerHour: 1000,
    },
    createInMemoryStorage(),
  );
});

afterEach(() => {
  disposeCourtListenerService();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const context = { tenantId: 'snapshot-tenant' };
const cases = [
  {
    label: 'opinion',
    tool: getOpinionTool,
    input: { cluster_id: 8 },
    cold: ['/clusters/8/', '/opinions/', '/dockets/9/'],
    warm: ['/dockets/9/'],
  },
  {
    label: 'selected docket (PACER)',
    tool: getDocketTool,
    input: { docket_id: 9, document_ids: [12] },
    cold: ['/dockets/9/', '/docket-entries/'],
    warm: [],
  },
  {
    label: 'selected docket (SCOTUS)',
    tool: getDocketTool,
    input: { docket_id: 72483612, document_ids: [292018] },
    cold: ['/dockets/72483612/', '/scotus-docket-entries/', '/scotus-documents/292018/'],
    warm: [],
  },
  { label: 'audio', tool: getOralArgumentTool, input: { id: 13 }, cold: ['/audio/13/'], warm: [] },
  {
    label: 'disclosure',
    tool: getFinancialDisclosureTool,
    input: { disclosure_id: 14 },
    cold: ['/financial-disclosures/14/'],
    warm: [],
  },
];

it.each(cases)(
  '$label measures first, warm, cold, and full responses',
  async ({ tool, input, cold, warm }) => {
    const call = async (cursor: string | undefined, expectedPaths: string[], timestamp: string) => {
      paths.length = 0;
      const wire = await runToolContract(tool, { ...input, cursor }, { context });
      expect(paths).toEqual(expectedPaths);
      expect(wire.isError).not.toBe(true);
      const value = tool.output.parse(wire.structuredContent);
      expect(value.source_fetched_at).toBe(timestamp);
      const textBlocks = wire.content.flatMap((block) =>
        block.type === 'text' ? [block.text] : [],
      );
      expect(textBlocks.join('\n').replaceAll('\\-', '-').replaceAll('\\.', '.')).toContain(
        timestamp,
      );
      expect(Buffer.byteLength(JSON.stringify(wire.content))).toBeLessThanOrEqual(24_000);
      expect(Buffer.byteLength(JSON.stringify(wire.structuredContent))).toBeLessThanOrEqual(24_000);
      return value;
    };

    const first = await call(undefined, cold, start);
    expect(first.kind).toBe('outline');
    const cursor = first.retrieval?.next_cursor ?? undefined;
    expect(cursor).toBeTypeOf('string');
    vi.advanceTimersByTime(1000);
    const warmPage = await call(cursor, warm, start);
    expect(warmPage.kind).toBe('page');
    expect(await call(cursor, warm, start)).toEqual(warmPage);
    paths.length = 0;
    const cancelled = await runToolContract(
      tool,
      { ...input, cursor },
      { context: { ...context, signal: AbortSignal.abort() } },
    );
    expect(cancelled.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(JSON.stringify(cancelled.content)).toContain('cancelled');
    expect(paths).toEqual([]);

    vi.setSystemTime(later);
    const coldPage = await call(cursor, cold, later);
    expect(coldPage.retrieval).toEqual(warmPage.retrieval);

    text = 'short replacement';
    vi.advanceTimersByTime(1000);
    const fresh = await call(undefined, cold, '2026-11-13T16:05:01.000Z');
    expect(fresh.kind).toBe('full');
    for (const expectedPaths of [warm, cold]) {
      paths.length = 0;
      const stale = await runToolContract(tool, { ...input, cursor }, { context });
      expect(paths).toEqual(expectedPaths);
      expect(stale.structuredContent).toMatchObject({
        error: { data: { reason: 'stale_cursor' } },
      });
      expect(JSON.stringify(stale.content)).toContain('stale_cursor');
      vi.advanceTimersByTime(300_000);
    }
  },
);

it('keeps overlapping document selections independently warm in one docket', async () => {
  const continuations = [];
  for (const document_ids of [[12], [12, 16], [16]]) {
    const args = { docket_id: 9, document_ids };
    paths.length = 0;
    const outline = await runToolContract(getDocketTool, args, { context });
    expect(paths).toEqual(['/dockets/9/', '/docket-entries/']);
    const value = getDocketTool.output.parse(outline.structuredContent);
    expect(value.kind).toBe('outline');
    expect(value.document_ids).toEqual(document_ids);
    const cursor = value.retrieval?.next_cursor ?? undefined;
    expect(cursor).toBeTypeOf('string');

    paths.length = 0;
    const request = { ...args, cursor };
    const page = await runToolContract(getDocketTool, request, { context });
    expect(paths).toEqual([]);
    expect(page.structuredContent).toMatchObject({
      kind: 'page',
      entries_source: 'pacer',
      document_ids,
      selected_documents: [{ id: document_ids[0], uid: null, entry_id: 11 }],
      source_fetched_at: new Date().toISOString(),
    });
    expect(JSON.stringify(page.content)).toContain(
      document_ids[0] === 12
        ? 'A court record with details'
        : 'A separate exhibit from another filing',
    );
    continuations.push({ request, page });
    vi.advanceTimersByTime(1000);
  }

  for (const { request, page } of continuations) {
    paths.length = 0;
    const replay = await runToolContract(getDocketTool, request, { context });
    expect(paths).toEqual([]);
    expect(replay).toEqual(page);
  }
});

it('caches multi-document SCOTUS selections (2+N cold, 0 warm), retries transient 503s, and never caches detail failures', async () => {
  // Multi-doc selection: 2 + 2 = 4 cold requests, 0 warm.
  const multiArgs = { docket_id: 72483612, document_ids: [292018, 292019] };
  paths.length = 0;
  const outline = await runToolContract(getDocketTool, multiArgs, { context });
  expect(outline.isError).not.toBe(true);
  expect(paths).toEqual([
    '/dockets/72483612/',
    '/scotus-docket-entries/',
    '/scotus-documents/292018/',
    '/scotus-documents/292019/',
  ]);
  const cursor =
    getDocketTool.output.parse(outline.structuredContent).retrieval?.next_cursor ?? undefined;
  expect(cursor).toBeTypeOf('string');

  paths.length = 0;
  const warmPage = await runToolContract(getDocketTool, { ...multiArgs, cursor }, { context });
  expect(warmPage.isError).not.toBe(true);
  expect(paths).toEqual([]);
  expect(warmPage.structuredContent).toMatchObject({
    kind: 'page',
    entries_source: 'scotus',
    selected_documents: [{ id: 292018, uid: 'scotus_292018', entry_id: 879174 }],
  });

  // Never caches a docket_entry ownership failure on cold replay.
  vi.setSystemTime(later);
  scotusEntryOwner = 'https://snapshot.invalid/api/rest/v4/scotus-docket-entries/999999/';
  paths.length = 0;
  const badOwner = await runToolContract(getDocketTool, { ...multiArgs, cursor }, { context });
  expect(badOwner.structuredContent).toMatchObject({
    error: { data: { reason: 'document_ownership_unverified' } },
  });
  // Stops on first detail failure (292018) without spending a request on 292019.
  expect(paths).toEqual([
    '/dockets/72483612/',
    '/scotus-docket-entries/',
    '/scotus-documents/292018/',
  ]);

  // Never caches a 404 on /scotus-documents/{id}/ either.
  scotusEntryOwner = 'https://snapshot.invalid/api/rest/v4/scotus-docket-entries/879174/';
  scotusDocStatus = 404;
  paths.length = 0;
  const missingDoc = await runToolContract(getDocketTool, { ...multiArgs, cursor }, { context });
  expect(missingDoc.structuredContent).toMatchObject({
    error: { data: { reason: 'not_found' } },
  });
  expect(paths).toEqual([
    '/dockets/72483612/',
    '/scotus-docket-entries/',
    '/scotus-documents/292018/',
  ]);

  // Recovers through real withRetry loop when /scotus-documents/292018/ hits one transient 503 then 200.
  scotusDocStatus = 200;
  scotusTransientFailures = 1;
  paths.length = 0;
  const retryPromise = runToolContract(getDocketTool, { ...multiArgs, cursor }, { context });
  await vi.runAllTimersAsync();
  const recovered = await retryPromise;
  expect(recovered.isError).not.toBe(true);
  expect(paths).toEqual([
    '/dockets/72483612/',
    '/scotus-docket-entries/',
    '/scotus-documents/292018/',
    '/scotus-documents/292018/',
    '/scotus-documents/292019/',
  ]);
});

it('binds entries_source into retrieval cursor digests so source flips fail as stale_cursor', async () => {
  const args = { docket_id: 9, document_ids: [12] };
  const first = await runToolContract(getDocketTool, args, { context });
  const parsed = getDocketTool.output.parse(first.structuredContent);
  expect(parsed.entries_source).toBe('pacer');
  const cursor = parsed.retrieval?.next_cursor ?? undefined;
  expect(cursor).toBeTypeOf('string');

  // Expire snapshot and flip docket 9 from PACER to SCOTUS with identical doc ID and text.
  vi.setSystemTime(later);
  docket9CourtId = 'scotus';
  paths.length = 0;
  const flipped = await runToolContract(getDocketTool, { ...args, cursor }, { context });
  expect(paths).toEqual(['/dockets/9/', '/scotus-docket-entries/']);
  expect(flipped.structuredContent).toMatchObject({
    error: { data: { reason: 'stale_cursor' } },
  });
});

it('never caches an ownership failure and keeps default docket listing live', async () => {
  const args = { docket_id: 9, document_ids: [12] };
  const first = await runToolContract(getDocketTool, args, { context });
  const cursor =
    getDocketTool.output.parse(first.structuredContent).retrieval?.next_cursor ?? undefined;
  expect(cursor).toBeTypeOf('string');
  vi.setSystemTime(later);
  owner = 99;
  const rejected = await runToolContract(getDocketTool, { ...args, cursor }, { context });
  expect(rejected.structuredContent).toMatchObject({
    error: { data: { reason: 'document_ownership_unverified' } },
  });
  owner = 9;
  paths.length = 0;
  const recovered = await runToolContract(getDocketTool, { ...args, cursor }, { context });
  expect(recovered.isError).not.toBe(true);
  expect(paths).toEqual(['/dockets/9/', '/docket-entries/']);
  paths.length = 0;
  for (let i = 0; i < 2; i++) {
    const listing = await runToolContract(getDocketTool, { docket_id: 9 }, { context });
    expect(listing.isError).not.toBe(true);
    expect(listing.structuredContent).not.toHaveProperty('source_fetched_at');
  }
  expect(paths).toEqual(['/dockets/9/', '/docket-entries/', '/dockets/9/', '/docket-entries/']);
});
