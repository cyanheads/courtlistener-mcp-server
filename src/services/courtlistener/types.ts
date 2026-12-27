/**
 * @fileoverview Domain types for the CourtListener API client.
 * @module services/courtlistener/types
 */

/** Paginated list response envelope from the CourtListener REST API. */
export interface CourtListenerPage<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

/**
 * A single opinion variant nested inside an opinion search result. `/search/?type=o`
 * returns one row per *cluster*, with every opinion filed in that case nested under
 * `opinions[]` — and the matched excerpt lives here, not on the cluster row.
 */
export interface OpinionSearchVariant {
  author_id: number | null;
  /** Opinion IDs this variant cites — the same index the `cites:` query field keys on. */
  cites: number[];
  download_url: string | null;
  id: number;
  /** Relative storage path (e.g. "pdf/2017/12/06/….pdf"); null when not stored. */
  local_path: string | null;
  per_curiam: boolean;
  /** Matched text excerpt for this variant; empty when the match carried none. */
  snippet: string;
  /** Label-expanded by the search API (e.g. "combined-opinion"); `/opinions/` serves the raw code ("010combined"). */
  type: string;
}

/** Opinion search result item from the search API. */
export interface OpinionSearchResult {
  caseName: string;
  caseNameFull: string;
  citation: string[];
  citeCount: number;
  cluster_id: number;
  court: string;
  court_id: string;
  dateFiled: string;
  docket_id: number;
  docketNumber: string;
  judge: string;
  /** Per-variant opinion rows. The matched `snippet` is on these, never on the cluster row. */
  opinions: OpinionSearchVariant[];
  status: string;
}

/** Individual opinion variant within a cluster. */
export interface Opinion {
  author_id: number | null;
  download_url: string | null;
  /**
   * Opinion text variants. CourtListener populates a different field depending
   * on the import source — `html`/`plain_text` are often empty for pre-2000 case
   * law, while `html_with_citations` (and `xml_harvard`) carry the full text.
   */
  html: string;
  html_anon_2020?: string;
  html_columbia?: string;
  html_lawbox?: string;
  html_with_citations?: string;
  id: number;
  /** Relative storage path for CourtListener's hosted binary copy; null or omitted when not stored. */
  local_path?: string | null;
  /** URI strings pointing to cited opinions (e.g., ".../opinions/12345/"). */
  opinions_cited?: string[];
  per_curiam: boolean;
  plain_text: string;
  type: string;
  xml_harvard?: string;
}

/** Full opinion cluster from /clusters/{id}/. */
export interface OpinionCluster {
  /** Upstream returns snake_case `case_name` — not the camelCase form the search API uses. */
  case_name: string;
  case_name_full: string;
  citation_count: number;
  /** `volume` is a TextField upstream (`BaseCitation`, cl/search/models.py) — a string, not a number. */
  citations: Array<{ volume: string; reporter: string; page: string; type: number }>;
  court: string;
  court_id?: string;
  date_filed: string;
  docket: string; // resource URI
  docket_id?: number;
  docket_number?: string;
  id: number;
  judges: string;
  posture: string;
  precedential_status: string;
  sub_opinions: Opinion[];
  syllabus: string;
  /** Whether the bounded opinion-variant walk reached the end. */
  variants_completion?: { complete: boolean; next_cursor: string | null };
}

/**
 * Docket search result item from `/search/?type=r`. Note the response carries no
 * document total — `recap_documents` is a small sample of matched entries, not the
 * docket's full filing list (use courtlistener_get_docket for that).
 */
export interface DocketSearchResult {
  assigned_to_id?: number | null;
  assignedTo: string | null;
  /** Attorney names of record on this docket. */
  attorney?: string[];
  case_name_full?: string;
  caseName: string;
  cause: string;
  court: string;
  court_id: string;
  dateFiled: string;
  dateTerminated: string | null;
  docket_id: number;
  docketNumber: string;
  /** Law firm names of record on this docket. */
  firm?: string[];
  jurisdictionType?: string;
  juryDemand: string;
  pacer_case_id: string | null;
  /** Party names. `party_name` is the *input* filter; the response key is `party`. */
  party?: string[];
  recap_documents?: Array<{
    id: number | null;
    /** Source-prefixed identifier for non-PACER documents (e.g. "scotus_1257911"); null for PACER rows. */
    uid?: string | null;
    description: string;
    document_number: number | null;
    document_type?: string | null;
    /** Date the parent docket entry was filed — the response has no `date_filed`. */
    entry_date_filed?: string;
    entry_number?: number | null;
    /** Relative RECAP storage path; null when no copy is stored. */
    filepath_local?: string | null;
    is_available: boolean;
    page_count?: number | null;
    short_description?: string | null;
  }>;
  referred_to_id?: number | null;
  referredTo?: string | null;
  /** Nature-of-suit label, usually code-prefixed (e.g. "830 Patent"); empty for non-civil dockets. */
  suitNature?: string;
}

/** Which upstream entry collection populated a docket's entries. */
export type DocketEntriesSource = 'pacer' | 'scotus';

/** Full docket from /dockets/{id}/. */
export interface Docket {
  appeal_from_str?: string | null;
  assigned_to?: string | null;
  assigned_to_str: string | null;
  audio_files?: string[];
  case_name: string;
  case_name_full: string;
  cause: string;
  clusters?: string[];
  court: string;
  court_id?: string;
  date_argued?: string | null;
  date_filed: string;
  date_last_filing?: string | null;
  date_terminated: string | null;
  docket_entries: DocketEntry[];
  /** Total entry count from /docket-entries/ or /scotus-docket-entries/; null when upstream supplies no numeric count. */
  docket_entries_count?: number | null;
  /**
   * Next page number to fetch from /docket-entries/ or /scotus-docket-entries/?docket=...&page=N;
   * null when the fetched page is the last accessible page. Both endpoints are page-paginated
   * (their `next` is a `...&page=N` URL, not a cursor token), so this is populated as a
   * stringified page number — set the same way docket_entries_count is.
   */
  docket_entries_next_page?: string | null;
  docket_entries_overflow?: { remaining_entries: number | null };
  docket_number: string;
  /** Upstream entry collection that populated `docket_entries` ('scotus' vs 'pacer'). */
  entries_source?: DocketEntriesSource;
  id: number;
  jurisdiction_type: string;
  jury_demand: string;
  nature_of_suit?: string | null;
  pacer_case_id: string | null;
  referred_to?: string | null;
  referred_to_str: string | null;
}

/** A single document attached to a PACER/RECAP or Supreme Court docket entry. */
export interface DocketDocument {
  absolute_url?: string | null;
  attachment_number: number | null;
  description: string;
  /**
   * Document number. /docket-entries/ serializes this as a string ("1" or "70-1");
   * /scotus-docket-entries/ serializes it as an integer (e.g. 363400). (The /search/
   * endpoint returns it as an int — see DocketSearchResult.)
   */
  document_number: number | string | null;
  filepath_local: string | null;
  id: number;
  is_available?: boolean | null;
  page_count: number | null;
  /** Embedded extracted filing text; null/absent is distinct from empty text. */
  plain_text?: string | null;
}

/** Supreme Court filing document from /scotus-docket-entries/ embeds or /scotus-documents/{id}/. */
export interface ScotusDocument extends DocketDocument {
  /** Owning /scotus-docket-entries/{id}/ resource URI (present on /scotus-documents/{id}/, absent on list embeds). */
  docket_entry?: string | null;
  resource_uri?: string | null;
  url?: string | null;
}

/** A single docket entry from /docket-entries/ (PACER) or /scotus-docket-entries/ (Supreme Court). */
export interface DocketEntry {
  date_filed: string;
  description: string;
  /** Explicit owning docket relation from /docket-entries/ or /scotus-docket-entries/; never infer from document URLs. */
  docket?: string | number | null;
  entry_number: number | null;
  id: number;
  /** Attached documents from /docket-entries/ (PACER/RECAP). */
  recap_documents?: DocketDocument[];
  /** Attached documents from /scotus-docket-entries/ (Supreme Court). */
  scotus_documents?: ScotusDocument[];
}

/** A single Supreme Court docket entry from /scotus-docket-entries/. */
export interface ScotusDocketEntry extends DocketEntry {
  resource_uri?: string | null;
  scotus_documents: ScotusDocument[];
  sequence_number?: string | null;
}

/**
 * A position row nested inside a person search result. Unlike `PersonPosition`
 * (from `/positions/`), every coded column here arrives already label-expanded —
 * `selection_method` is "Appointment (President)", not "a_pres" — and `appointer`
 * is the appointing president's name, not a resource URI.
 */
export interface PersonSearchPosition {
  appointer: string | null;
  /** Court ID (e.g. "scotus"); null for non-judicial positions. */
  court_exact: string | null;
  court_full_name: string | null;
  date_start: string | null;
  /** Null while the judge still holds the position. */
  date_termination: string | null;
  /** Free-text title for non-judicial roles (e.g. "Assistant district attorney"); '' otherwise. */
  job_title: string | null;
  /** Employer for non-judicial roles; null or '' otherwise. */
  organization_name: string | null;
  position_type: string | null;
  selection_method: string | null;
  /** Expanded label (e.g. "Appointed to Other Judgeship"); '' when still serving. */
  termination_reason: string | null;
}

/** Person/judge search result. */
export interface PersonSearchResult {
  /** Expanded ABA rating labels (e.g. "Well Qualified"), not the rating codes. */
  aba_rating: string[];
  dob: string | null;
  dob_city: string | null;
  dob_state: string | null;
  gender: string;
  id: number; // person_id
  name: string;
  /** Expanded party labels (e.g. "Democratic"); the codes are on `political_affiliation_id`. */
  political_affiliation: string[];
  /** Every position the person has held. Court and appointment data live only here. */
  positions: PersonSearchPosition[];
  school: string[];
}

/** Full person/judge record from /people/{id}/. */
export interface Person {
  /** Inline objects with rating codes (e.g., "q", "wq"). */
  aba_ratings: Array<{ rating: string; year_rated: number | null }>;
  date_dob: string | null;
  date_dod: string | null;
  /**
   * Precision CourtListener actually recorded for `date_dob`, as a strftime
   * format string — `"%Y"`, `"%Y-%m"`, or `"%Y-%m-%d"`; `""` when unset. A
   * year-only record is stored as `YYYY-01-01`, so the month and day of
   * `date_dob` are placeholders unless this says `"%Y-%m-%d"`.
   */
  date_granularity_dob: string | null;
  /** Precision recorded for `date_dod`; same three values as `date_granularity_dob`. */
  date_granularity_dod: string | null;
  dob_city: string | null;
  dob_state: string | null;
  educations: Array<{
    school: { name: string };
    degree_level: string | null;
    /** Year the degree was awarded. Upstream's column is `degree_year`; there is no `graduation_year`. */
    degree_year: number | null;
  }>;
  /** Integer ID for FJC cross-referencing; null if not available. */
  fjc_id: number | null;
  gender: string;
  id: number;
  name_first: string | null;
  /** The /people/ endpoint can omit the derived full name. */
  name_full?: string | null;
  name_last: string | null;
  name_middle?: string | null;
  name_suffix?: string | null;
  /** Inline objects with party codes (e.g., "r", "d"). */
  political_affiliations: Array<{
    political_party: string;
    date_start: string | null;
    date_end: string | null;
  }>;
  /** Populated by a separate /positions/?person={id} call — URI strings on /people/{id}/. */
  positions: PersonPosition[];
  /**
   * True when the bounded `/positions/` page walk stopped with pages outstanding, so
   * `positions` holds a prefix of the person's history rather than all of it. Set by
   * `getPerson`; absent on payloads that never went through it.
   */
  positions_truncated?: boolean;
}

/** Position record from /positions/?person={id}. */
export interface PersonPosition {
  /** URI string for the appointing position; null if not applicable. */
  appointer: string | null;
  /** Nested court object with id, full_name, short_name; null if not a judicial position. */
  court: { id: string; full_name: string; short_name: string } | null;
  date_confirmation: string | null;
  /**
   * Precision recorded for `date_start` — the same three strftime values as
   * `Person.date_granularity_dob`, `""` when unset. A year-only start date is
   * stored as `YYYY-01-01`, so the month and day are placeholders.
   */
  date_granularity_start: string | null;
  /** Precision recorded for `date_termination`; same three values. */
  date_granularity_termination: string | null;
  date_nominated: string | null;
  date_start: string | null;
  date_termination: string | null;
  how_selected: string | null;
  /**
   * Free-text title for a role that has no `position_type` code (e.g. "Assistant
   * district attorney"). Upstream's own guidance is that `position_type` "may be
   * blank if job_title is complete instead", so a non-judicial row carries its
   * only description here; `''` on judicial rows.
   */
  job_title: string | null;
  nomination_process: string | null;
  /** Employer for a non-judicial role; `''` or null when the row has a `court`. */
  organization_name: string | null;
  /** Coded position type (e.g. "jud"); null for non-judicial rows — see `job_title`. */
  position_type: string | null;
  /** Coded termination reason (e.g. "other_pos"); `''` while still serving. */
  termination_reason: string | null;
}

/** Court record from /courts/. */
export interface Court {
  citation_string: string;
  full_name: string;
  has_opinion_scraper: boolean;
  has_oral_argument_scraper: boolean;
  id: string;
  in_use: boolean;
  jurisdiction: string;
  short_name: string;
}

/** Oral argument audio search result. */
export interface AudioSearchResult {
  caseName: string;
  court: string;
  court_id: string;
  dateArgued: string | null;
  docket_id: number;
  docketNumber: string;
  download_url: string | null;
  duration: number;
  id: number; // audio_id
  judge: string;
  local_path: string | null;
  panel_ids: number[];
  snippet: string;
}

/**
 * Why a cluster's court is or is not on the payload.
 * - `resolved` — the docket lookup returned a court.
 * - `no_docket` — the cluster carries no `docket_id`, so there is nothing to resolve from.
 * - `lookup_failed` — a request was spent on the docket and it yielded no court.
 * - `over_budget` — no request was spent: the per-call budget ran out, or the walk stopped
 *   early on a 429.
 */
export type CourtResolution = 'resolved' | 'no_docket' | 'lookup_failed' | 'over_budget';

/**
 * One opinion cluster a citation resolved to. `/citation-lookup/` embeds
 * CourtListener's `OpinionClusterSerializer`, which is built on the OpinionCluster
 * model — the court lives on the linked *docket*, so it is absent here and has to
 * be resolved separately from `docket_id`.
 */
export interface CitationCluster {
  case_name: string | null;
  /** All known citation strings for this case. */
  citations: string[];
  /** Times other opinions have cited this case. */
  cite_count: number | null;
  cluster_id: number | null;
  /**
   * Court display name resolved from the cluster's docket. Each resolution is its own
   * upstream request, so it is bounded per call — null when the docket lookup was
   * skipped past that bound, failed, or the cluster carries no docket_id.
   */
  court: string | null;
  /** Filterable court identifier from the same lookup; null under the same conditions as `court`. */
  court_id: string | null;
  /**
   * Which of those conditions applies — `resolved`, `no_docket`, `lookup_failed`, or
   * `over_budget`. Without it every unresolved case is the same null court.
   */
  court_resolution: CourtResolution;
  date_filed: string | null;
  /** Linked docket — pass to courtlistener_get_docket. */
  docket_id: number | null;
  judges: string | null;
  precedential_status: string | null;
}

/**
 * One citation `/citation-lookup/` extracted from the submitted text, with everything
 * it resolved to. Upstream returns one of these per citation found, each carrying its
 * own status — a single request can mix resolved, ambiguous, and unresolved entries.
 */
export interface CitationMatch {
  /** Citation text as upstream matched it in the input. */
  citation: string;
  /** Clusters this citation resolved to; more than one when `status` is 300. */
  clusters: CitationCluster[];
  /** Upstream's explanation when `status` is not 200; empty string otherwise. */
  error_message: string;
  normalized_citation: string | null;
  /**
   * Per-citation resolution status: 200 one match, 300 several candidates,
   * 400 unrecognized reporter, 404 no match, 429 past the per-request citation cap.
   */
  status: number;
}

/** A single gift line item embedded in a financial disclosure. */
export interface FinancialGift {
  description: string;
  source: string;
  /** Pre-formatted dollar string (e.g., "$6,580.00"); empty when not reported. */
  value: string;
}

/**
 * Line-item category shapes from /financial-disclosures/{id}/. Each category
 * arrives inline as an array of these rows. Only the fields the detail tool
 * surfaces are declared; extraction metadata (resource_uri, timestamps,
 * back-references) is omitted. Coded columns (income/value/method) carry
 * single-letter AO form codes decoded to dollar ranges in the tool layer.
 */

/** An investment holding (Part VII). Coded income/value/method columns. */
export interface Investment {
  /** Name of the holding (e.g. "Citibank, N.A. Accounts"). */
  description: string;
  /** End-of-period gross-value code (J–P4); '' if none. */
  gross_value_code: string;
  /** Valuation-method code (Q–W); '' if none. */
  gross_value_method: string;
  id: number;
  /** Income-amount code during the reporting period (A–H2); '' if none. */
  income_during_reporting_period_code: string;
  /** Income type (e.g. "Interest", "Dividend", "Rent"); '' if none. */
  income_during_reporting_period_type: string;
  redacted: boolean;
  /** Transaction date as filed (e.g. "03/10/2022"); '' if none. */
  transaction_date_raw: string;
  /** Transaction during the period (e.g. "Buy", "Sold"); '' if none. */
  transaction_during_reporting_period: string;
  /** Transaction gain code (A–H2); '' if none. */
  transaction_gain_code: string;
  /** Identity of the transaction partner; '' if none. */
  transaction_partner: string;
  /** Transaction value code (J–P4); '' if none. */
  transaction_value_code: string;
}

/** A debt or liability (Part VII). */
export interface Debt {
  creditor_name: string;
  description: string;
  id: number;
  redacted: boolean;
  /** Gross-value code for the debt (J–P4); '' if none. */
  value_code: string;
}

/** An outside position held by the filer (Part I). */
export interface DisclosurePosition {
  id: number;
  organization_name: string;
  /** Position title (e.g. "Governing Director"). */
  position: string;
  redacted: boolean;
}

/** A travel reimbursement (Part IV). */
export interface Reimbursement {
  /** Dates as filed (e.g. "April 3-5, 2022"). */
  date_raw: string;
  id: number;
  /** Items reimbursed (e.g. "Transportation, Lodging and Meals"). */
  items_paid_or_provided: string;
  location: string;
  purpose: string;
  redacted: boolean;
  source: string;
}

/** Non-investment income of the filer (Part II). */
export interface NonInvestmentIncome {
  /** Date as filed (e.g. "3/10/2022"). */
  date_raw: string;
  id: number;
  /** Amount as filed — usually a dollar string (e.g. "$10,116.00"). */
  income_amount: string;
  redacted: boolean;
  /** Source and type of the income. */
  source_type: string;
}

/** Income of the filer's spouse (Part III). */
export interface SpouseIncome {
  date_raw: string;
  id: number;
  redacted: boolean;
  /** Source and type of the spousal income. */
  source_type: string;
}

/** A continuing agreement or arrangement (Part VIII). */
export interface Agreement {
  date_raw: string;
  id: number;
  /** Parties to and terms of the agreement. */
  parties_and_terms: string;
  redacted: boolean;
}

/**
 * Judicial financial disclosure from /financial-disclosures/{id}/ (and the list
 * endpoint). Line-item categories arrive inline as arrays — investments can run
 * to hundreds of coded entries per filing, so the search tool surfaces counts
 * while courtlistener_get_financial_disclosure returns the itemized rows.
 */
export interface FinancialDisclosure {
  agreements: Agreement[];
  debts: Debt[];
  /** URL to the source disclosure PDF on CourtListener; null if unavailable. */
  filepath: string | null;
  gifts: FinancialGift[];
  has_been_extracted: boolean;
  id: number;
  investments: Investment[];
  is_amended: boolean;
  non_investment_incomes: NonInvestmentIncome[];
  page_count: number | null;
  /** Resource URI for the filer — extract the person id and chain to get_judge. */
  person: string;
  positions: DisclosurePosition[];
  reimbursements: Reimbursement[];
  /** Report-type code (-1 unknown, 0 nomination, 1 initial, 2 annual, 3 final). */
  report_type: number;
  spouse_incomes: SpouseIncome[];
  year: number;
}

/** Role entry for a party within a specific docket — party_types[] from /parties/. */
export interface PartyType {
  /** Docket this role applies to — a `.../dockets/<id>/` URL from /parties/, or a numeric ID/string. */
  docket: number | string;
  /** Role name for this docket, e.g. "Plaintiff", "Defendant", "Petitioner", "Respondent". */
  name: string;
}

/** Attorney–party relationship from the /parties/ response (embedded in party's attorneys[]). */
export interface AttorneyRelationship {
  /** Numeric attorney ID — pass to /attorneys/{id}/ for name and contact. */
  attorney_id: number;
  /** Date the relationship ended (ISO 8601); null while the attorney is still of record. */
  date_action: string | null;
  /**
   * Docket this relationship applies to. A party record aggregates relationships across every
   * docket the party has appeared on, so this is the only way to scope attorneys to one case.
   */
  docket_id: number;
  /**
   * Numeric role code from the party–attorney relationship (e.g. 2 = "Lead attorney").
   * Nullable upstream — the field is optional on CourtListener's `Role` model, so it
   * arrives null when the PACER role text could not be mapped to a code.
   */
  role: number | null;
}

/** Attorney detail from /attorneys/{id}/. */
export interface AttorneyDetail {
  /** Free-text address/phone block as returned by the API. */
  contact_raw: string;
  /** Email address if separately recorded; empty string if not. */
  email: string;
  /** Fax number if separately recorded; empty string if not. */
  fax: string;
  /** Attorney person ID. */
  id: number;
  /** Attorney display name. */
  name: string;
  /** Phone number if separately recorded; empty string if not. */
  phone: string;
}

/** A party and their attorneys for a docket, assembled from /parties/ + /attorneys/. */
export interface Party {
  /** Attorneys of record for this party on this docket. */
  attorneys: {
    attorney_id: number;
    /** Resolution state independent of a source record's possibly empty name. */
    resolution?: 'resolved' | 'not_found' | 'not_fetched';
    name: string;
    contact_raw: string;
    /** Role code as sent by upstream; null when it recorded no code. */
    role_code: number | null;
    /**
     * Decoded role_code label; the stringified code when upstream sends one outside the
     * enum, "Unrecorded" when it sends none.
     */
    role: string;
    /** Date the relationship ended; null while the attorney is still of record. */
    date_action: string | null;
  }[];
  /** Additional metadata from upstream (e.g., pro se status, date range). */
  extra_info: string;
  /** Upstream party record ID. */
  id: number;
  /** Party display name (e.g., "Jane Doe", "Acme Corporation"). */
  name: string;
  /** Role for this docket derived from party_types[].name (e.g., "Plaintiff", "Defendant"); null if unavailable. */
  role: string | null;
}

/** Full oral argument audio record from /audio/{id}/. */
export interface Audio {
  case_name: string;
  case_name_full: string;
  /** Resource URI for the docket — extract the id and chain to get_docket. */
  docket: string;
  download_url: string | null;
  duration: number;
  id: number;
  /** Free-text judge names; frequently empty on this endpoint. */
  judges: string;
  local_path_mp3?: string | null;
  /** Person resource URIs for the panel judges (e.g. ".../people/77/") — extract each id and chain to get_judge. */
  panel: string[];
  source: string;
  stt_status: number;
  /** Speech-to-text transcript; empty until transcription completes. */
  stt_transcript: string;
}
