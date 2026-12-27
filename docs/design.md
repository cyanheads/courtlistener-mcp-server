# courtlistener-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `courtlistener_search_opinions` | Full-text search across 9M+ written court opinions with field-level filtering | `q`, `court`, `filed_after`, `filed_before`, `status`, `order_by`, `page_size` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_get_opinion` | Fetch the text and metadata for an opinion cluster, with bounded continuation | `cluster_id`, `sections`, `text`, `cursor` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_get_citations` | Retrieve the citation network for an opinion: what it cites, and what cites it | `cluster_id`, `direction`, `statuses`, `court`, `filed_after`, `filed_before`, `order_by`, `page_size` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_search_dockets` | Search RECAP federal court dockets with party name, attorney, court, and date filters | `q`, `court`, `filed_after`, `filed_before`, `party_name`, `page_size` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_get_docket` | Fetch docket metadata and entries for a single federal case by docket ID | `docket_id`, `entries_page`, `entries_order`, `document_ids`, `cursor` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_get_parties` | Fetch parties and attorneys of record for a RECAP federal docket | `docket_id`, `cursor`, `attorney_cursor`, `page_size` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_search_judges` | Search judge/person records by name, appointing president, court, or political affiliation | `q`, `name`, `appointer`, `court`, `political_affiliation`, `page_size` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_get_judge` | Fetch biographical profile, appointment history, and education for a single judge | `person_id` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_lookup_courts` | List courts filtered by jurisdiction type, active/inactive status, and scraper coverage | `jurisdiction`, `status`, `has_opinion_scraper` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_lookup_citation` | Resolve legal citations (e.g., "410 U.S. 113") to cluster IDs and case metadata — one entry per citation found in the input | `citation` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_search_oral_arguments` | Search appellate oral argument audio recordings by case name, court, and date argued | `q`, `court`, `argued_after`, `argued_before`, `page_size` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_get_oral_argument` | Retrieve recording metadata, court and storage links, and available transcript | `id`, `sections`, `cursor` | `readOnlyHint`, `idempotentHint` |
| `courtlistener_search_financial_disclosures` | Find judicial disclosure filings by judge and year | `judge_id`, `year`, `cursor` | `readOnlyHint`, `openWorldHint` |
| `courtlistener_get_financial_disclosure` | Retrieve decoded disclosure line items with bounded continuation | `disclosure_id`, `categories`, `cursor` | `readOnlyHint`, `idempotentHint` |

---

## Overview

**courtlistener-mcp-server** exposes the CourtListener/RECAP dataset — 9M+ full-text federal and state court opinions, PACER-sourced docket data, judge biographical records, and an opinion citation network — via the CourtListener REST API v4.4.

The primary use case is legal research and precedent analysis: finding relevant opinions, tracing how a landmark decision's reasoning has propagated through subsequent rulings, looking up a judge's background, and cross-referencing court activity with legislative and regulatory actions.

Built on [Free Law Project's](https://free.law/) open-access infrastructure. Opinions are government works in the public domain; bulk data carries Public Domain Mark (CC PDM 1.0).

---

## Requirements

- CourtListener API token (free account at courtlistener.com) — required for all endpoints except `/courts/`; the search endpoint works unauthenticated but rate limits are tighter
- Rate limits — **very tight on the free tier:** CourtListener publishes 5 req/min, 50 req/hr, 125 req/day, and all three windows apply simultaneously; actual limits vary by token tier, so the Retry-After returned on a 429 is the authoritative wait, not the published figure. Free Law Project membership or commercial agreement unlocks higher limits. Every tool design must respect this: most tools make 1–2 upstream calls, opinion detail and either citation direction spend three (plus one per extra page of opinion variants on a case that filed many), and the ceiling is the five citation lookup spends when it resolves the courts of four distinct dockets. `/citation-lookup/` is additionally metered by citations submitted rather than by call, so one request over a long passage can consume several citations' worth of quota.
- RECAP docket coverage is crowd-sourced from PACER — completeness varies by court and case. Treat docket data as "best available" not authoritative.
- The citation network lives in the search index (`cites:(id)` query) — no dedicated citation REST endpoint is accessible unauthenticated. The authenticated `/opinions-cited/` endpoint is the higher-fidelity path with auth.
- No write operations exposed to the tool surface (RECAP upload, alerts, tags are all excluded)
- CourtListener has a weekly maintenance window: Thursdays 21:00–23:59 PT

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `CourtListenerService` | CourtListener REST API v4 | All tools |

Single service, single base URL. Auth via `Authorization: Token <token>` header. Resilience: every request is metered through one process-wide pacer holding the minute and hour windows, so a multi-request tool call and two concurrent calls draw from the same budget; a 429 closes that gate for the interval upstream reported, and the call waits it out when the interval fits its remaining budget and fails fast with the reset time when it does not. A call that can open no slot inside its wait budget is refused before a request is spent. 5xx retries with exponential backoff; HTML error pages are detected at parse.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `COURTLISTENER_API_TOKEN` | Yes | API token from courtlistener.com account settings. CourtListener's published free-tier limits are 5 req/min, 50/hr, 125/day; actual limits vary by token tier. |
| `COURTLISTENER_BASE_URL` | No | Override API base URL (default: `https://www.courtlistener.com/api/rest/v4`) |

---

## Domain Mapping

| Noun | Operations | Endpoint |
|:-----|:-----------|:---------|
| Opinion cluster | search, get | `/search/?type=o`, `/clusters/{id}/` |
| Docket | search, get | `/search/?type=r`, `/dockets/{id}/`, `/docket-entries/` (PACER/RECAP), `/scotus-docket-entries/` + `/scotus-documents/{id}/` (Supreme Court) |
| Parties/attorneys | get (by docket) | `/parties/?docket={id}`, `/attorneys/` (batch) |
| Judge/person | search, get | `/search/?type=p`, `/people/{id}/` |
| Court | list/filter | `/courts/` |
| Oral argument | search, get | `/search/?type=oa`, `/audio/{id}/` |
| Financial disclosure | search, get | `/financial-disclosures/`, `/financial-disclosures/{id}/` |
| Citations | cited-by, cites | `/search/?q=cites:(id)&type=o`, `/search/?q=id:(id)&type=o` after resolving cluster variants |
| Citation string | resolve | `/citation-lookup/` (POST, auth required) |

**Not tooled (excluded):**
- RECAP upload, email, fetch (`/recap/`, `/recap-email/`, `/recap-fetch/`) — write operations
- Alerts/docket-alerts — user account management
- Tags/docket-tags — organizational tooling
- Visualizations — SCOTUS-specific, niche utility
- Party cross-docket aggregation or entity-resolution across cases

---

## Implementation Order

1. Config and server setup (`server-config.ts`, `COURTLISTENER_API_TOKEN`)
2. `CourtListenerService` — base client with auth, retry, rate-limit error classification
3. `courtlistener_search_opinions` — primary entry point for most workflows
4. `courtlistener_get_opinion` — single cluster fetch
5. `courtlistener_get_citations` — citation network via search and variant citation lists
6. `courtlistener_lookup_citation` — citation string resolver (POST to `/citation-lookup/`)
7. `courtlistener_search_judges` + `courtlistener_get_judge`
8. `courtlistener_lookup_courts` — reference data
9. `courtlistener_search_dockets` + `courtlistener_get_docket`
10. `courtlistener_search_oral_arguments`

Each step is independently testable.

---

## Tool Detail

### `courtlistener_search_opinions`

Search the 9M+ opinion corpus. Returns a list of opinion cluster summaries with embedded opinion snippets.

Keyword searches (`courtlistener_search_opinions`, `courtlistener_search_dockets`, `courtlistener_search_judges`, `courtlistener_search_oral_arguments`) declare `inputAliases: { query: 'q', limit: 'page_size' }`, and the remaining three `page_size` tools (`courtlistener_search_financial_disclosures`, `courtlistener_get_citations`, `courtlistener_get_parties`) declare `inputAliases: { limit: 'page_size' }`; send one spelling per call (`courtlistener_get_docket` uses `entries_page_size` and `courtlistener_lookup_courts` uses `page`, so neither accepts `limit`). On all four keyword searches, `q` is optional when at least one non-empty filter is supplied — omitting `q` sends `q: "*"` upstream (and `courtlistener_search_opinions` reports `effectiveQuery: "*"`). Passing `q: "*"` explicitly still works; an explicit empty or whitespace-only `q`, or omitting `q` with no non-empty filter, fails locally as `empty_query`. Search and citation `court` filters resolve known IDs case-insensitively to canonical spelling and normalize space/comma separators. Unfamiliar IDs retain their casing. Bundled IDs inform empty-result guidance but never exclude a live ID. Opinion and oral search request highlighting and remove its markup. Generated citation searches retain opening excerpts. A preview uses the first variant that supplies one and is not evidence of citation treatment.

Opinion search omits `opinions[].cites` unless `include: ["cites"]` is selected. The complete array then retains its source order and field path without another upstream request.

**Input schema:**
```ts
q: z.string().trim().optional()
  .describe('Full-text query. Optional when at least one filter (court, filed_after, filed_before, status) is set — omit q or pass "*" for a filter-only search. Supports field syntax (caseName:"roe v wade", court_id:scotus, judge:"Alito") and boolean operators (AND, OR, NOT).'),
court: z.string().optional()
  .describe('Filter to a specific court by court ID (e.g., "scotus", "ca9", "nyed"). Use courtlistener_lookup_courts to find court IDs.'),
filed_after: z.string().optional()
  .describe('Earliest filing date (ISO 8601, e.g., "2020-01-01"). Narrows search to opinions filed on or after this date.'),
filed_before: z.string().optional()
  .describe('Latest filing date (ISO 8601). Narrows search to opinions filed before or on this date.'),
status: z.enum(['Published', 'Unpublished', 'Errata', 'Separate', 'In-chambers', 'Relating-to', 'Unknown']).optional()
  .describe('Opinion publication status. "Published": precedential. "Unpublished": not citable as precedent in most jurisdictions. "Errata": corrections. "Separate": separate opinion filed outside main cluster. "In-chambers": single-justice order. "Relating-to": companion or related-case order. Omit to use CourtListener’s Published default.'),
order_by: z.enum(['score desc', 'dateFiled desc', 'dateFiled asc', 'citeCount desc']).optional().default('score desc')
  .describe('Result ordering. "score desc" (default) ranks by relevance. "citeCount desc" surfaces most-cited opinions first.'),
include: z.array(z.enum(['cites'])).optional(), // full per-variant cited opinion IDs
page_size: z.number().int().min(1).optional().default(20)
  .describe('Positive requested size, bounded to 20 upstream; page_sizing reports requested, bounded and actual rows.'),
cursor: z.string().optional()
  .describe('Pagination cursor from a previous response\'s next_cursor field. Omit for the first page.'),
```

**Output:**
```ts
{
  totalCount: number,           // total matching opinions
  results: Array<{
    cluster_id: number,         // primary ID for follow-up calls
    case_name: string,
    case_name_full: string,
    court: string,
    court_id: string,           // chaining: pass to court filter
    date_filed: string,
    docket_number: string,
    docket_id: number,          // chaining: courtlistener_get_docket
    citations: string[],        // formatted citation strings (e.g., "410 U.S. 113")
    cite_count: number,         // how many times this opinion has been cited
    judges: string,
    status: string,
    snippet: string,            // upstream query context; filter-only queries can return opening text
  }>,
  next_cursor: string | null,   // pagination token
}
```

**Errors:**
| Reason | Code | When | Retryable |
|:-------|:-----|:-----|:----------|
| `rate_limited` | `RateLimited` | 429 response or request-slot wait budget exhausted | No — wait out the reported Retry-After interval |
| `invalid_query` | `ValidationError` | CourtListener rejects caller-authored query or filter syntax with a recognized diagnostic | No — correct syntax before searching again |
| `empty_query` | `ValidationError` | `q` is empty or whitespace-only after trimming, or `q` is omitted without any non-empty filter | No — supply search terms or a filter |

---

### `courtlistener_get_opinion`

Fetch text and metadata for an opinion cluster. A cluster groups all opinions filed in a case (majority, concurrence, dissent, per curiam). Small responses return full variants; oversized selections use bounded outline and page responses. Select variants with `sections` and continue with `cursor` until `retrieval.next_cursor` is null. `variants_completion` describes the fetched source independently of retrieval completion.

Primary cursor identity and coordinates derive from cluster and opinion fields before optional docket backfill. Live docket enrichment is applied when fitting the final response, so its success or failure cannot invalidate new primary cursors or move their ranges. Oversized backfill has an independent `enrichment_cursor` / `enrichment_retrieval` stream; collect its chunks only within one `source_id`, restarting when that ID changes. A metadata-only page can finish primary retrieval while enrichment remains. Legacy v1 primary cursors retain their historical digest/layout semantics.

Outline entries expose variant labels, author IDs, and per-curiam flags. An oversized label stays recoverable on its variant's data path. `text: "plain" | "html" | "both"` chooses text representations without changing variant metadata; omission retains both and existing cursor bindings. Plain text falls back to readable markup when the source lacks a text copy. Non-default text modes have distinct cursor bindings.

**Input schema:**
```ts
cluster_id: z.number().int()
  .describe('Opinion cluster ID — identifies a case decision and groups all opinion variants (majority, concurrence, dissent). Obtain from courtlistener_search_opinions, courtlistener_lookup_citation, or from docket results that link to opinions.'),
sections: z.array(z.string()).optional(), // opinion_<id> names from this cluster
text: z.enum(['plain', 'html', 'both']).optional(),
cursor: z.string().optional(), // primary retrieval.next_cursor
enrichment_cursor: z.string().optional(), // enrichment_retrieval.next_cursor
```

**Full-response fields (bounded responses can defer fields):** See [the output schema](../src/mcp-server/tools/definitions/get-opinion.tool.ts) for `kind`, source completion, enrichment status, and both retrieval envelopes.
```ts
{
  cluster_id: number,
  case_name: string,
  case_name_full: string,
  court: string,
  court_id: string,
  date_filed: string,
  docket_id: number,
  docket_number: string,
  judges: string,
  citations: string[],
  cite_count: number,          // total citations from other opinions
  precedential_status: string,
  syllabus: string,
  posture: string,
  opinions: Array<{
    id: number,
    type: string,              // "lead-opinion", "concurrence", "dissent", "combined-opinion"
    author_id: number | null,
    per_curiam: boolean,
    html_text?: string,        // source markup when selected by text mode
    plain_text?: string,       // readable text when selected by text mode
    cites: number[],           // opinion IDs this opinion cites
    download_url: string | null, // originating court's copy
    local_path: string | null,   // CourtListener's hosted copy (https://storage.courtlistener.com/...); preferred over download_url
  }>,
}
```

**Errors:**
| Reason | Code | When | Retryable |
|:-------|:-----|:-----|:----------|
| `not_found` | `NotFound` | Cluster ID does not exist | No — verify ID from search |
| `rate_limited` | `RateLimited` | 429 response or request-slot wait budget exhausted | No — wait out the reported Retry-After interval |

---

### `courtlistener_get_citations`

Retrieve the citation network for an opinion cluster. Supports two directions: opinions cited BY this opinion (outbound references) and opinions that CITE this opinion (inbound — measures precedential influence). This is the primary tool for tracing legal precedent chains.

Note on depth: the free tier supports shallow traversal — following 1–2 hops of a single important case is practical; deep multi-hop analysis across 10+ cases exhausts the daily budget quickly. Citation data shows *what* cites *what*, not *how* — whether a precedent was affirmed, distinguished, or limited requires reading the citing opinion text via `courtlistener_get_opinion`.

Both directions default to Published opinions. Optional `statuses` selects one or more upstream status facets; `filed_before` and `filed_after` apply in both directions. Only `cited_by` supports `order_by`, applied upstream before pagination. Inbound totals count filtered clusters; outbound totals remain the unfiltered distinct cited-opinion count.

**Input schema:**
```ts
cluster_id: z.number().int()
  .describe('Opinion cluster ID to retrieve citations for. Identifies a case decision; obtain from courtlistener_search_opinions or courtlistener_lookup_citation.'),
direction: z.enum(['citing', 'cited_by']).default('cited_by')
  .describe('"cited_by" (default): opinions that cite this one — measures precedential influence and downstream adoption. "citing": opinions this one cites — reveals the authority chain the court relied on.'),
court: z.string().optional()
  .describe('Filter results to a specific court (e.g., "scotus", "ca9"). Applies to both directions.'),
filed_after: z.string().optional()
  .describe('Limit to citations filed after this date (ISO 8601). For "cited_by", useful for "how has this precedent been applied recently?"'),
filed_before: z.string().optional(),
statuses: z.array(z.enum(OPINION_STATUSES)).min(1).optional(),
order_by: z.enum(OPINION_ORDERS).optional(), // cited_by only
page_size: z.number().int().min(1).optional().default(20)
  .describe('Requested size, bounded to 20. cited_by has an upstream minimum of 20; citing slices the bounded number of cited IDs before filtering. Full upstream result pages are preserved.'),
cursor: z.string().optional()
  .describe('Pagination cursor from a previous response\'s next_cursor field.'),
```

**Output:**
```ts
{
  source_cluster_id: number,
  source_case_name: string,
  direction: 'citing' | 'cited_by',
  observed_total: number,
  totalCount?: number,       // omitted when source variants make the total partial
  total_is_partial: boolean,
  results: Array<{
    cluster_id: number,
    case_name: string,
    court: string,
    court_id: string,
    date_filed: string,
    citations: string[],
    cite_count: number,       // this opinion's own citation count (its authority weight)
    snippet: string,          // opening excerpt, not citation context
  }>,
  next_cursor: string | null,
}
```

**Implementation note:** Both directions fetch the source cluster and walk its `/opinions/` variants. `cited_by` searches `cites:(opinion_id)` with an opaque upstream cursor. `citing` deduplicates the variants' `opinions_cited` IDs, slices them by a nonnegative safe decimal integer offset, then searches that slice; its total counts distinct opinions before filters. A filtered empty page retains continuation when IDs remain. An offset at or past the end returns the source name, total, empty results, and null continuation without searching. Invalid offsets fail before fetching the cluster. A normal invocation costs three requests, plus one per extra variant page.

**Errors:**
| Reason | Code | When | Retryable |
|:-------|:-----|:-----|:----------|
| `rate_limited` | `RateLimited` | 429 response or request-slot wait budget exhausted | No — wait out the reported Retry-After interval |
| `invalid_cursor` | `ValidationError` | A citing cursor is not a nonnegative safe decimal integer offset | No — pass next_cursor from a citing response or omit cursor |

---

### `courtlistener_lookup_citation`

Resolve legal citations (e.g., "410 U.S. 113", "93 S. Ct. 705") to opinion cluster IDs and case metadata. Enables workflows that start from a known citation rather than a search query. Upstream parses the submitted text with eyecite and answers per citation found, so the output is a list, not a single record.

**Input schema:**
```ts
citation: z.string().trim()
  .describe('Text to extract citations from — normally a single citation (e.g., "410 U.S. 113", "347 U.S. 483", "93 S. Ct. 705"), but any passage works and every citation in it is resolved. Supports standard reporter formats. Up to 64,000 characters, which is CourtListener's own ceiling.'),
max_court_lookups: z.number().int().min(0).max(MAX_COURT_BACKFILL_LIMIT).optional().default(COURT_BACKFILL_LIMIT)
  .describe('How many distinct dockets this call may spend a request on to resolve cluster courts. 0 skips court resolution; MAX_COURT_BACKFILL_LIMIT (20) is the ceiling.'),
```

Blank and oversized input are both rejected before the request is sent — `CitationAPIRequestSerializer.text` is a `CharField(max_length=64_000)`, so a longer passage is refused upstream after the request is already spent.

**Output:**
```ts
{
  matches: Array<{
    citation: string,                    // as upstream matched it in the text
    normalized_citation: string | null,  // canonical form CourtListener uses
    status: number,                      // per-citation: 200 one case, 300 several
                                         // candidates, 400 unrecognized reporter,
                                         // 404 no match, 429 past the citation cap
    status_label: string,
    error_message: string,               // upstream's explanation; '' when status is 200
    clusters: Array<{
      cluster_id: number | null,
      case_name: string | null,
      court: string | null,              // backfilled from docket_id — see note
      court_id: string | null,
      court_resolution: 'resolved' | 'no_docket' | 'lookup_failed' | 'over_budget',
      date_filed: string | null,
      docket_id: number | null,
      citations: string[],               // all known citations for this case
      cite_count: number | null,
      precedential_status: string | null,
      judges: string | null,
    }>,
  }>,
}
```

**Implementation note:** Uses `POST /citation-lookup/` with `{"text": citation}`. `IsAuthenticated` is on the viewset, so there is no unauthenticated path and no search fallback. Upstream returns `[]` only when eyecite parsed no citation at all — that is the sole `not_found` case; a citation that parses but matches nothing is an entry with `status: 404`. The embedded `OpinionClusterSerializer` has no `court` field (the court lives on the linked docket), so `court`/`court_id` are resolved from `docket_id` at one `/dockets/{id}/` request each, sequentially, bounded by `max_court_lookups` (default `COURT_BACKFILL_LIMIT`); the walk stops early on the first rate-limited response. Each cluster's `court_resolution` names why a court is or isn't populated, and the response notice separately counts clusters left unresolved by budget exhaustion versus a failed lookup — only the former is worth retrying with a larger budget.

**Errors:**
| Reason | Code | When | Retryable |
|:-------|:-----|:-----|:----------|
| `not_found` | `NotFound` | No citation could be parsed from the submitted text | No — reformat the citation |
| `rate_limited` | `RateLimited` | 429 | No — honor Retry-After |
| `empty_citation` | `ValidationError` | `citation` is empty or whitespace-only after trimming | No — supply a citation |
| `citation_too_long` | `ValidationError` | `citation` exceeds the 64,000-character ceiling CourtListener accepts | No — trim or split the passage |

---

### `courtlistener_search_dockets`

Search RECAP federal court dockets. RECAP is a crowd-sourced mirror of PACER (the federal court filing system) — coverage varies by court and date. Returns docket metadata with up to 3 sample document entries per docket. Accepts `inputAliases: { query: 'q', limit: 'page_size' }`; `q` is optional when at least one non-empty filter (`court`, `party_name`, `filed_after`, `filed_before`) is supplied (omitting `q` sends `q: "*"` upstream; explicit empty/whitespace `q` or omitting `q` without a filter fails locally as `empty_query`).

Default rows carry indexed `party_count`, `attorney_count`, and `firm_count`: null for absent source arrays, zero for empty arrays. Complete names are opt-in with `include: ["parties", "attorneys", "firms"]`. These counts are not docket-scoped representation totals; use `courtlistener_get_parties` for that relationship. In `sample_documents[]`, `id` is a PACER document ID (`null` for Supreme Court and other non-PACER rows), `uid` carries the source-prefixed identifier (`"scotus_<id>"` for non-PACER rows, `null` for PACER rows), and unavailable SCOTUS/non-PACER rows render `[unavailable]` instead of `[requires PACER]`; pass `docket_id` to `courtlistener_get_docket` to list selectable entries (which routes `court_id === "scotus"` to Supreme Court entries). Search `totalCount` is an upstream estimate for large result sets.

**Input schema:**
```ts
q: z.string().trim().optional()
  .describe('Query terms matched against case name, docket number, party names, and attorney names. Optional when at least one filter (court, party_name, filed_after, filed_before) is set — omit q or pass "*" for a filter-only search.'),
court: z.string().optional()
  .describe('Filter to a specific federal court ID (e.g., "dnd", "cacd", "deb" for Delaware Bankruptcy). Use courtlistener_lookup_courts to find court IDs.'),
party_name: z.string().trim().optional()
  .describe('Filter to dockets listing a specific party by name — can be used without q or combined (AND) with q. More precise than including party names in q when the party name is known.'),
include: z.array(z.enum(['parties', 'attorneys', 'firms'])).optional(),
filed_after: z.string().optional()
  .describe('Earliest case filing date (ISO 8601).'),
filed_before: z.string().optional()
  .describe('Latest case filing date (ISO 8601).'),
page_size: z.number().int().min(1).optional().default(20)
  .describe('Positive requested size, bounded to 20 upstream; page_sizing reports requested, bounded and actual rows.'),
cursor: z.string().optional()
  .describe('Pagination cursor from a previous response\'s next_cursor field.'),
```

**Output:**
```ts
{
  totalCount: number,           // approximate for large docket result sets
  results: Array<{
    docket_id: number,          // chaining: courtlistener_get_docket
    case_name: string,
    court: string,
    court_id: string,
    date_filed: string,
    date_terminated: string | null,
    docket_number: string,
    pacer_case_id: string | null,
    assigned_to: string | null,
    assigned_to_id: number | null,
    referred_to_id: number | null,
    cause: string,
    jury_demand: string,
    party_count: number | null,
    attorney_count: number | null,
    firm_count: number | null,
    parties?: string[],        // when included
    attorneys?: string[],      // when included
    firms?: string[],          // when included
    sample_documents: Array<{   // up to 3 sample filings
      id: number | null,        // PACER document ID; null for SCOTUS and other non-PACER rows
      uid: string | null,       // source-prefixed ID (e.g. "scotus_<id>") for non-PACER rows; null for PACER rows
      description: string,
      short_description: string | null,
      date_filed: string,
      document_number: number | null,
      is_available: boolean,
    }>,
  }>,
  next_cursor: string | null,
  coverage_note: string,        // "RECAP coverage is partial. Documents with is_available=false require a PACER account or CourtListener RECAP filing — fetching their PDFs is not exposed by this server."
}
```

---

### `courtlistener_get_docket`

Fetch docket metadata and one entries page for a federal case, routing Supreme Court dockets (`court_id === "scotus"`) to `/scotus-docket-entries/` (with `/scotus-documents/{id}/` for selected documents) and all other federal dockets to PACER/RECAP `/docket-entries/`. Both listing and selected responses carry `entries_source: "pacer" | "scotus"`; on selected responses `entries_source` is included in the normalized view hashed into the retrieval cursor digest. Pass the numeric value of the top-level `next_cursor` as `entries_page`. Listings include linked opinion, audio, and judge IDs alongside `date_argued`, `suit_nature`, `appeal_from`, and `date_last_filing` from the same docket request. Each document carries `uid` (`"scotus_<id>"` for Supreme Court rows; `null` for PACER/RECAP rows), `document_number` normalizes to `string | null`, and unavailable Supreme Court listing rows render `[unavailable]` rather than `[requires PACER]`.

On PACER/RECAP dockets, entries default to ascending `entry_number`, and `entries_order: "newest_first"` sends `-date_filed,-id`. On Supreme Court dockets, `entry_number` may be `null`, and requests send composite `order_by` (`id,date_created` default / `-id,-date_created` for `newest_first`) to select page-number pagination (`?page=N`, numeric `count`, 404 `"Invalid page."`) — omitted or single-key `order_by` falls back to cursor pagination upstream and ignores `?page=N`. Inclusive filing-date bounds (`entries_filed_from`, `entries_filed_to`) and newest-first order let callers reach recent filings beyond CourtListener's 100-page window. Selected-document retrieval binds the filters and order because they determine page membership.

`document_ids` selects documents on that page in the docket's `entries_source` namespace. Each selected entry must explicitly carry a `docket` relation matching `docket_id`; absent IDs fail as `document_not_on_page` and unverified ownership fails as `document_ownership_unverified` before text is returned. On PACER/RECAP dockets, embedded `plain_text` is read directly from `/docket-entries/` (**2 requests** cold: docket + entries page; **0 requests** warm on snapshot continuations). On Supreme Court dockets, each selected document without embedded `plain_text` fetches `/scotus-documents/{id}/` sequentially in ascending ID order and verifies its `docket_entry` URI against the owning entry ID (`document_ownership_unverified`) before snapshot admission (**2 + N requests** cold for `N` selected documents; **0 requests** warm on snapshot continuations). Selection performs no page walk, PDF extraction, or PACER purchase. Raw `plain_text` and source/storage links are preserved; `text_status` distinguishes `available`, `unavailable`, `not_extracted`, and `unknown` independently of file availability. Oversized selections use the shared 24,000-byte retrieval contract on both response surfaces. Continue with `cursor`, retaining docket ID, entries page, date bounds, order, and normalized selection. `retrieval.next_cursor` is separate from entries pagination. Listing-only fields are optional in selected responses.

**Input schema:**
```ts
docket_id: z.number().int()
  .describe('Docket ID from a search result\'s docket_id field or from an opinion cluster result.'),
entries_page: z.number().int().min(1).optional().default(1),
document_ids: z.array(z.number().int().positive().safe()).min(1).optional(), // scoped to entries_source namespace
cursor: z.string().optional(), // selected-document retrieval.next_cursor
entries_page_size: z.number().int().min(1).optional().default(20)
  .describe('Positive requested size, bounded to 50 upstream. CourtListener ignores it and serves fixed 20-row pages (limit is not an alias).'),
entries_filed_from: z.iso.date().optional(),
entries_filed_to: z.iso.date().optional(),
entries_order: z.enum(['entry_number', 'newest_first']).optional(),
```

**Listing fields:** Selected responses instead expose `kind`, `entries_source`, `document_ids`, `selected_documents`, and optional retrieval fields alongside docket/page identity and entries continuation. See [the output schema](../src/mcp-server/tools/definitions/get-docket.tool.ts) for both modes.
```ts
{
  docket_id: number,
  entries_source: 'pacer' | 'scotus',
  case_name: string,
  case_name_full: string,
  court: string,
  court_id: string,
  date_filed: string,
  date_terminated: string | null,
  docket_number: string,
  pacer_case_id: string | null,
  assigned_to: string | null,
  referred_to: string | null,
  cause: string,
  jury_demand: string,
  jurisdiction_type: string,
  total_entries: number | null, // unknown when upstream supplies no numeric count; never page length
  entries: Array<{
    id: number,
    entry_number: number | null, // may be null on Supreme Court dockets
    date_filed: string,
    description: string,
    documents: Array<{
      id: number,
      uid: string | null,             // "scotus_<id>" for Supreme Court rows; null for PACER/RECAP
      document_number: string | null,
      attachment_number: number | null,
      description: string,
      is_available: boolean,
      page_count: number | null,
      filepath_local: string | null,  // CourtListener storage URL if available
    }>,
  }>,
}
```

---

### `courtlistener_search_judges`

Search judge/person records. Returns biographical data, appointment history, and position list. Accepts `inputAliases: { query: 'q', limit: 'page_size' }`. `q` is optional when at least one non-empty filter (`name`, `appointer`, `court`, `political_affiliation`) is supplied (omitting `q` sends `q: "*"` upstream; explicit empty/whitespace `q` or omitting `q` with no filter fails locally as `empty_query`). Use `name` for targeted judge-name lookups without matching former clerks or biographical text; `name` and `appointer` are trimmed before filtering and can be used without `q` or ANDed with `q` and other filters.

**Input schema:**
```ts
q: z.string().trim().optional()
  .describe('Full-text query across judge records (biographical text, courts, cities, clerkships, keywords). Optional when at least one filter (name, appointer, court, political_affiliation) is set — omit q or pass "*" for a filter-only search.'),
name: z.string().trim().optional()
  .describe('Filter by judge name (e.g., "Alito", "Sotomayor"). Matches the person\'s name rather than biographical mentions like former clerks. Can be used without q or combined (AND) with q and other filters.'),
appointer: z.string().trim().optional()
  .describe('Filter by appointing president\'s last name (e.g., "Obama", "Trump", "Biden"). Matches against the appointer field in position records.'),
court: z.string().optional()
  .describe('Filter to judges who have held a position at this court (e.g., "scotus", "ca9"). Use court_id strings from courtlistener_lookup_courts.'),
political_affiliation: z.enum(['d', 'r', 'i', 'l', 'g', 'u']).optional()
  .describe('Filter by political affiliation: d=Democrat, r=Republican, i=Independent, l=Libertarian, g=Green Party, u=Unknown/unconfirmed. Based on party of the appointing president or election affiliation.'),
page_size: z.number().int().min(1).optional().default(20)
  .describe('Positive requested size, bounded to 20 upstream.'),
cursor: z.string().optional()
  .describe('Pagination cursor from a previous response\'s next_cursor field.'),
```

**Output:**
```ts
{
  totalCount: number,
  results: Array<{
    person_id: number,          // chaining: courtlistener_get_judge
    name: string,
    gender: string,
    dob: string | null,
    dob_city: string | null,
    dob_state: string | null,
    political_affiliation: string[],
    aba_rating: string[],
    schools: string[],
    current_position: {
      court: string | null,
      court_id: string | null,
      position_type: string | null,
      appointer: string | null,
      date_start: string | null,
    } | null,
  }>,
  next_cursor: string | null,
}
```

---

### `courtlistener_get_judge`

Fetch full biographical profile for a single judge: appointment history across all courts, education, political affiliations, and ABA ratings.

**Input schema:**
```ts
person_id: z.number().int()
  .describe('Judge person ID from a search result\'s person_id field. Identifies a specific judge across all courts they have served on.'),
```

**Output:**
```ts
{
  person_id: number,
  name: string,
  gender: string,
  dob: string | null,
  dob_city: string | null,
  dob_state: string | null,
  dod: string | null,
  fjc_id: string | null,        // Federal Judicial Center ID (cross-reference)
  aba_ratings: string[],
  political_affiliations: Array<{
    affiliation: string,
    date_start: string | null,
    date_end: string | null,
  }>,
  education: Array<{
    school: string,
    degree: string | null,
    year: number | null,
  }>,
  positions: Array<{
    court: string,
    court_id: string,           // chaining: filter opinions by this judge's court
    position_type: string,      // e.g., "District Judge", "Circuit Judge", "Justice"
    appointer: string | null,
    nomination_process: string | null,
    date_nominated: string | null,
    date_confirmation: string | null,
    date_start: string | null,
    date_termination: string | null,
    termination_reason: string | null,
  }>,
}
```

---

### `courtlistener_lookup_courts`

List courts filtered by jurisdiction, active status, and scraper coverage. The bundled snapshot serves ID-only requests without spending upstream quota. Full records come from the live page. If it is unavailable, its status distinguishes that failure from a fetched empty page.

**Input schema:**
```ts
// Codes and labels mirror upstream's `Court.JURISDICTIONS` exactly (services/courtlistener/
// jurisdictions.ts), since `CourtFilter.jurisdiction` is a choice filter: a value outside the
// set is a 400, not an empty result. `T` (Testing) is the one choice omitted — CourtViewSet's
// queryset excludes those courts, so filtering on it can only ever match zero rows.
jurisdiction: z.enum(COURT_JURISDICTION_CODES).optional()
  .describe(`Jurisdiction type — ... F=Federal Appellate, FD=Federal District, FB=Federal Bankruptcy, FBP=Federal Bankruptcy Panel, FS=Federal Special, S=State Supreme, SA=State Appellate, ST=State Trial, SS=State Special, SAG=State Attorney General, TRS=Tribal Supreme, TRA=Tribal Appellate, TRT=Tribal Trial, TRX=Tribal Special, TS=Territory Supreme, TA=Territory Appellate, TT=Territory Trial, TSP=Territory Special, MA=Military Appellate, MT=Military Trial, C=Committee, I=International. Omit to list all. ...`),
// Upstream's `in_use` is a boolean exact-match filter, so in_use=true and in_use=false
// return disjoint sets whose sizes sum to the unfiltered total. A forwarded boolean
// cannot express "both", which is what the tri-state exists for: 'active' → in_use=true,
// 'inactive' → in_use=false, 'any' → the parameter is omitted.
status: z.enum(['active', 'inactive', 'any']).optional().default('active')
  .describe("Which bench to return. 'active' (default) returns only courts CourtListener currently scrapes; 'inactive' returns only the historical and defunct courts it no longer scrapes; 'any' returns both."),
has_opinion_scraper: z.boolean().optional()
  .describe('Filter to courts with active opinion scraping. Useful when planning search queries — courts without scrapers have sparse coverage.'),
```

**Output:**
```ts
{
  totalCount: number,
  courts: Array<{
    id: string,                  // court_id for use in search filters
    full_name: string,
    short_name: string,
    citation_string: string,     // e.g., "9th Cir.", "SCOTUS"
    jurisdiction: string,
    has_opinion_scraper: boolean,
    has_oral_argument_scraper: boolean,
  }>,
  all_matching_court_ids: string[],          // complete filtered id set from a bundled
                                              // snapshot, no request cost; empty (not a
                                              // prefix) when the match count exceeds a
                                              // 1,000-id inlining ceiling
  all_matching_court_ids_complete: boolean,  // false only when the ceiling was hit
}
```

The snapshot (`src/services/courtlistener/court-names-data.ts`, regenerate via `bun run courts:snapshot`) covers all courts, active and historical — `/courts/` itself stays authoritative for full records and anything changed since the snapshot date.

---

### `courtlistener_search_oral_arguments`

Search appellate oral argument audio recordings — the largest public collection of oral argument audio. Returns recording metadata with download URL. Accepts `inputAliases: { query: 'q', limit: 'page_size' }`; `q` is optional when at least one non-empty filter (`court`, `argued_after`, `argued_before`) is supplied (omitting `q` sends `q: "*"` upstream; explicit empty/whitespace `q` or omitting `q` with no filter fails locally as `empty_query`).

**Input schema:**
```ts
q: z.string().trim().optional()
  .describe('Query terms matched against case name and transcribed argument text. Optional when at least one filter (court, argued_after, argued_before) is set — omit q or pass "*" for a filter-only search.'),
court: z.string().optional()
  .describe('Filter to a specific court (e.g., "scotus", "ca9").'),
argued_after: z.string().optional()
  .describe('Earliest date the case was argued (ISO 8601) — filters by argument date, not publication date.'),
argued_before: z.string().optional()
  .describe('Latest date the case was argued (ISO 8601).'),
page_size: z.number().int().min(1).optional().default(20)
  .describe('Positive requested size, bounded to 20 upstream.'),
cursor: z.string().optional()
  .describe('Pagination cursor from a previous response\'s next_cursor field.'),
```

**Output:**
```ts
{
  totalCount: number,
  results: Array<{
    audio_id: number,
    case_name: string,
    court: string,
    court_id: string,
    date_argued: string | null,
    docket_id: number,
    docket_number: string,
    judges: string,
    panel_ids: number[],         // chaining: courtlistener_get_judge
    duration_seconds: number,
    download_url: string | null, // MP3 download URL
    local_path: string | null,
    snippet: string,             // transcript excerpt where available
  }>,
  next_cursor: string | null,
}
```

---

## Workflow Analysis

### "Find case law on topic X" (most common)
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | Search opinions by keyword | `courtlistener_search_opinions(q="topic")` |
| 2 | Fetch full text of most relevant | `courtlistener_get_opinion(cluster_id)` |

### "Trace precedent from landmark case"
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | Resolve known citation to cluster ID | `courtlistener_lookup_citation(citation="410 U.S. 113")` |
| 2 | Find opinions that cite it (precedent spread) | `courtlistener_get_citations(cluster_id, direction="cited_by")` |
| 3 | Fetch notable downstream opinion | `courtlistener_get_opinion(cluster_id)` |

### "Look up a judge's record"
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | Search for judge | `courtlistener_search_judges(name="name", court="scotus")` |
| 2 | Full biography + appointment history | `courtlistener_get_judge(person_id)` |
| 3 | Find their authored opinions (optional) | `courtlistener_search_opinions(q='judge:"Last Name"', court=court_id)` |

### "Find docket entries for a case"
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | Search for docket | `courtlistener_search_dockets(q="party name", court="cacd")` |
| 2 | Full docket with entries | `courtlistener_get_docket(docket_id)` |

### "What courts should I search?"
| # | Call | Tool |
|:--|:-----|:-----|
| 1 | List active federal appellate courts | `courtlistener_lookup_courts(jurisdiction="F")` |

---

## Design Decisions

**Rate limits drive everything.** At the published free-tier windows (5 req/min, 50/hr, 125/day), a single complex agent session can exhaust the daily budget. Consequences:
- Request costs are bounded per tool; party resolution spends one party request plus up to five attorney pages, subject to the local request budget
- Page sizes accept positive requests but bound outgoing sizes (search/citations 20, parties 10, entries 50); metadata discloses requested, bounded and actual counts without trimming upstream pages
- Optional docket and attorney enrichment reports completion separately from source availability
- `courtlistener_get_citations` uses the search endpoint rather than paginating the `/opinions-cited/` REST endpoint across multiple pages; both directions first resolve the source cluster's opinion IDs, since the `cites:` index is keyed by opinion, not cluster
- Deep citation traversal (multi-hop: "what cites X, then what cites those 10 cases") burns through daily budget in one session. The server exposes the tool correctly but the rate-limit constraint is a free-tier reality. Free Law Project membership ($10/mo) unlocks higher limits for research use.

**Pace in the server, not in the agent.** Keeping per-call request counts low is not enough on its own — two tool calls in parallel, or one tool spending several upstream requests, trip the minute window with no request budget actually exhausted. A single process-wide queue in front of the client is what makes the window a property of the server rather than something each caller has to reason about, so the minute and hour windows are enforced there and a 429's `Retry-After` closes the gate for everyone queued behind it. Pacing deliberately stops at the minute and hour: the daily ceiling cannot be stretched by waiting, so a queue in front of it would trade a fast, honest failure for a slow one. Both windows are env-configurable because the published free-tier figures are a floor — actual limits vary by token tier.

**Citation network via search, not dedicated endpoint.** The `/opinions-cited/` REST endpoint requires auth and consumes daily quota per page. The search API's `cites:(id)` filter returns rich metadata for the whole network from one search call. Both directions first resolve the cluster's opinion variants: `cites:` keys on opinion IDs, and `citing` reads the variants' `opinions_cited` lists. A normal invocation therefore costs three calls, plus any extra variant pages; exhausted outbound offsets skip the search.

**Attorney continuations.** The parties cursor selects the page of relationships. A separate `attorney_cursor` carries the roster position, the IDs still needed and whether the walk began at the start. Binding that progress to the docket and parties page lets a stateless server stop at the last match and distinguish a full-roster miss from a detail returned earlier. Raw CourtListener cursors omit that history, so their unresolved IDs stay inconclusive. A caller can restart the walk by omitting `attorney_cursor`.

**Financial disclosure retrieval.** `courtlistener_search_financial_disclosures` supplies disclosure IDs; `courtlistener_get_financial_disclosure` fetches typed line items, decodes form codes, and pages oversized selected categories through bounded retrieval.

**Continuation snapshots.** First calls fetch fresh source; matching continuations can reuse raw source for five minutes from fetch completion. The shared cache isolates service identity, tenant, and source context, retains at most 16 MiB of serialized payload across 256 entries, and bypasses missing tenants or oversized sources. Successful selected-docket admission requires page membership, entry-to-docket ownership verification, and (for Supreme Court selections) sequential `/scotus-documents/{id}/` detail fetching with `docket_entry` back-link verification before admission — so warm continuations spend 0 requests for both PACER/RECAP and Supreme Court selections. Misses refetch and retain existing digest checks; failures never serve expired data. No in-flight fetch is shared, so one caller cannot cancel another's work. `source_fetched_at` is applied at finalization and counted in wire limits without changing source digests or legacy unit placement. Opinion primary snapshots exclude live docket enrichment; v1 and enrichment-only calls fetch primary source afresh.

**Default search detail.** Docket indexed-roster counts and opt-in arrays preserve page membership while reducing repeated names. Opinion search similarly makes per-variant citation ID arrays opt-in. Missing rosters remain unknown, distinct from empty rosters; neither indexed names nor citation edges establish a legal relationship on their own.

**Clusters vs. opinions distinction.** The search API returns `cluster_id` (the grouping of all opinions in a case), not individual opinion IDs. The `get_opinion` tool returns the full cluster with all opinion variants (majority, dissent, concurrence). This matches user mental model — "get me Obergefell" means the whole decision, not one opinion type.

**Oral argument detail retrieval.** `courtlistener_get_oral_argument` takes an audio ID from search or a docket and returns recording metadata, the originating court's `download_url`, CourtListener's `local_path` MP3, and the available transcript. Long transcripts and metadata follow the same bounded retrieval contract as opinions and disclosures.

**Embedded filing text without PDF extraction.** `courtlistener_get_docket` returns extracted text for `document_ids` on the requested entries page after verifying entry-to-docket ownership: PACER/RECAP dockets read embedded `plain_text` directly from `/docket-entries/` (2 requests cold), while Supreme Court dockets (`court_id === "scotus"`) fetch each selected document's `/scotus-documents/{id}/` detail record sequentially and verify its `docket_entry` back-link before snapshot admission (2 + N requests cold, 0 warm). Text availability is independent of the stored PDF's `is_available` flag. Source and storage links remain available, but the server does not download or parse PDFs, purchase PACER documents, or extract missing text.

---

## Known Limitations

- **A tight daily free-tier budget** (125 req/day published; varies by token tier). A session doing search + get + citations + judge lookup spends roughly 8–10 requests. Heavy users hit the daily cap within hours. Server should surface rate-limit state in error messages, distinguishing minute/hour/day throttle.
- **RECAP docket coverage is partial.** Not all PACER documents are publicly available — those marked `is_available: false` require RECAP filing or payment via CourtListener. The tool surface cannot fix this.
- **Opinion text may be partial or HTML.** Some opinions have no local text stored. `courtlistener_get_opinion` returns both `local_path` (CourtListener's hosted copy at `https://storage.courtlistener.com/...`, preferred) and `download_url` (the originating court's copy), recommending `local_path` first when text is absent.
- **Citation network is approximate.** CourtListener's citation extraction is automated — minor formatting variants can miss links. `cite_count` is directional guidance, not a definitive legal citation count.
- **No state court docket data.** RECAP is federal courts only (PACER). State court dockets are not available.

---

## API Reference

### Search type codes
| Code | Data |
|:-----|:-----|
| `o` | Opinion clusters (default) |
| `r` | Federal dockets with up to 3 nested docs |
| `rd` | PACER documents only |
| `d` | Federal dockets without document metadata |
| `p` | Judges/people |
| `oa` | Oral argument audio |

### Opinion search field syntax
- `caseName:`, `court_id:`, `judge:`, `docketNumber:`, `cites:(id)`, `status:`
- Date range: `filed_after`, `filed_before` as query params (not field syntax)
- Boolean: `AND`, `OR`, `NOT`

### Pagination
- `/search/`-backed tools (opinions, dockets, judges, oral arguments, citation network) are cursor-based (opaque string in `next` URL): do NOT use `page=N` — cursor pagination is required for consistent results
- Which paginator a non-`/search/` list endpoint gets is per-viewset, not a property of "non-search endpoints" as a class — check the viewset before assuming. `cl/api/pagination.py`'s `VersionBasedPagination` (the DRF default here) routes a v4 request to `CursorPagination` when the effective ordering key is in the viewset's `cursor_ordering_fields`, and to `PageNumberPagination` otherwise. A viewset that sets `pagination_class` explicitly opts out entirely.
- Page-number paginated, exposing a 1-indexed `page` input: `/docket-entries/` and `/scotus-docket-entries/` (`courtlistener_get_docket`; `/scotus-docket-entries/` uses composite `order_by` `id,date_created` or `-id,-date_created` so `VersionBasedPagination` selects `PageNumberPagination` rather than `CursorPagination`), and `/courts/` (`courtlistener_lookup_courts` — `CourtViewSet.pagination_class = PageNumberPagination`, the plain DRF paginator with no cursor support). Each caps the page at ~20 rows regardless of `page_size` and returns the next page number as `next_cursor`
- `/parties/` and `/attorneys/` both inherit `VersionBasedPagination` and default to `CursorPagination` because their `ordering = "-id"` sits inside `cursor_ordering_fields`. A page number re-serves the first page. Both emit `count` as a URL string. `courtlistener_get_parties` forwards the parties cursor directly and wraps the roster cursor with progress for the same parties page.

### Rate limit throttles (published free tier; actual limits vary by token tier)
| Window | Published limit |
|:-------|:----------------|
| Per minute | 5 requests |
| Per hour | 50 requests |
| Per day | 125 requests |

All three windows apply simultaneously. The most restrictive active throttle controls. 429 response includes `Retry-After` header.
