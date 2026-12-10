# H4 historical disclosure data contract

Status: design specification. This document does not claim that a production disclosure feed is connected.

## 1. Current limitation

The current `pit_financials` table is populated from Smart-Lab annual and quarterly pages. The source labels a row `Дата отчета`; that value is a report-date proxy, not a verified public disclosure timestamp. The incremental collector replaces all rows for a refreshed issuer. Therefore the table cannot reconstruct what investors could have known on a historical date, and it cannot identify later restatements reliably.

H4 must remain research-only until a separately verified disclosure source and append-only document history are available. Do not remove the `allowUnverifiedPitResearch` guard merely because date ordering checks pass.

## 2. Required data layers

### A. Disclosure event ledger (append-only)

One row per observed publication event:

- `issuer_id` / stable issuer identifier, plus mapped MOEX `secid`
- `source_code`, `source_event_id`, canonical source URL
- `published_at`: source-confirmed public publication timestamp, including timezone where supplied
- `observed_at`: timestamp when our collector first saw the event
- `event_type`: annual IFRS, interim IFRS, amendment/correction, other
- `document_id`, source status, raw metadata hash
- provenance and verification status

Never substitute report period end, Smart-Lab's `Дата отчета`, upload time, or our fetch time for `published_at`. If the source provides only a date, retain date precision explicitly; do not invent a time.

### B. Immutable document versions

One row per exact document version:

- source document identifier and issuer mapping
- disclosure event foreign key
- original URL, media type, byte size
- SHA-256 of downloaded bytes
- `downloaded_at`, parser version, extraction status
- supersedes / correction relationship when the source explicitly identifies one

A changed document with a different hash is a new version. Never overwrite bytes or extracted facts from an earlier version. Preserve the raw file in durable object/file storage; the database stores its immutable locator and hash.

### C. Facts tied to a document version

Store normalized financial facts with:

- document-version foreign key
- reporting standard, period start/end, duration and currency
- taxonomy / metric code, value, unit, scale
- source page/table/row or XBRL concept and context
- extraction method and confidence
- consolidation scope (group vs standalone)

Derived ratios (P/E, EV/EBITDA, FCF yield, growth) must record formula version and all input fact/version references. Do not treat a current Smart-Lab ratio as a historically observed fact.

## 3. As-of availability rule

A fact can enter a historical signal only if its disclosure event was publicly available by the signal cutoff. Convert the source timestamp to the MOEX trading calendar:

- publication before the relevant session cutoff: available for that session only if the timestamp and source convention prove it;
- publication after session close, on a weekend, or on a holiday: available no earlier than the next MOEX trading session;
- date-only disclosure with unknown time: conservatively available from the next MOEX trading session after that calendar date.

The system must preserve both original `published_at` precision and computed `available_from_session`. The latter is derived, never substituted for the source timestamp.

## 4. Source onboarding gates

Candidate discovery order:

1. Issuer investor-relations / official disclosure page with stable publication identifiers and downloadable original documents.
2. Official disclosure operator feed (for example, Interfax Centre for Disclosure) where API/FTP rights, costs, identifiers and retention terms have been explicitly confirmed.
3. MOEX disclosure/news metadata only where it links to an issuer publication and supplies defensible publication timing.

Before enabling a source, document: access method, authentication, rate limits, license/retention rights, historical depth, correction semantics, timestamp precision, issuer coverage and outage behavior. A search result or public HTML page is not evidence that a bulk API is free or licensed.

Smart-Lab remains a non-versioned convenience source unless independently proven otherwise. It may help discover candidate issuers/documents, but cannot certify PIT availability or revision history.

## 5. Acceptance criteria before H4 can leave research-only

- At least one approved source with stable issuer and event identifiers.
- Original disclosure metadata and exact document bytes retained immutably.
- Amendments/corrections create new versions and preserve prior versions.
- Historical as-of query returns only facts from versions public by the cutoff.
- Date-only and timezone edge cases are conservative and covered by tests.
- No current-page backfill is presented as historical disclosure history.
- Coverage and missing-document rates are visible per issuer and period.
- A reproducible H4 backtest uses only verified facts and reports source coverage separately from strategy performance.

## 6. Implementation sequence

1. Confirm a legally usable source and obtain a small sample spanning several issuers, annual/interim reports and at least one correction.
2. Add issuer/source identity mapping and append-only disclosure-event/document-version tables via a migration.
3. Implement a source adapter that stores raw metadata and bytes before parsing.
4. Add version-aware extraction and fact provenance; keep Smart-Lab ingestion in its existing research-only lane.
5. Implement the as-of query and MOEX-session availability derivation.
6. Add fixtures for after-close, weekend, holiday, date-only, corrected document and duplicate delivery.
7. Only then add a separate verified-PIT H4 path and compare it with the research-only legacy path.

No schema migration or source integration should be started before step 1 confirms the source contract. This avoids building an ingestion pipeline around an unavailable or impermissibly retained feed.
