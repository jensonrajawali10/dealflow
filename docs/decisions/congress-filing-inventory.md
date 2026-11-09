# Congress filing inventory (House half)

Date: 2026-11-10. Script: `npx tsx scripts/congress-inventory.ts` (re-runnable; caches the public yearly ZIPs and sampled PDFs in the git-ignored `.cache/congress/`).
Source: House Clerk public files (`disclosures-clerk.house.gov`), fetched at about 1 request per second with User-Agent `dealflow-research/0.1`.

## Senate: pending the owner's OK to accept the eFD agreement

The Senate eFD site requires accepting a legal agreement on how the reports may be used. Only the owner can accept it, and he has not. No request has been made to `efdsearch.senate.gov` and no code submits that agreement. The Senate columns below say "pending", and so does the Senate share of the Plan 3 review load.

## House table

"House PTRs" counts `FilingType` `P` entries in each year's index (`{YEAR}FD.xml`). "Scanned" means the PDF has under 200 characters of extractable text.
Two ways to count scanned filings:
- **Sample:** 20 PDFs per year, evenly spaced through the index (8 of 8 in 2013).
- **DocID rule (exact):** a PTR whose DocID does not start with `2` is a paper filing, and every one of them is a scanned image. This rule matched all 186 sampled PDFs with no exception (0 misses), so it counts the whole index without downloading anything. The sample estimates are shown to prove the rule, not to use.

| Year | House PTRs | Sample: scanned of 20 | Sample estimate | Scanned (exact, by DocID rule) | Scanned share | Senate electronic | Senate paper |
|---|---|---|---|---|---|---|---|
| 2012 | 0 | 0 | none | 0 | none | pending | pending |
| 2013 | 8 | 8 of 8 | 8 | 8 | 100% | pending | pending |
| 2014 | 0 | 0 | none | 0 | none | pending | pending |
| 2015 | 728 | 8 | 291 | 338 | 46% | pending | pending |
| 2016 | 765 | 9 | 344 | 315 | 41% | pending | pending |
| 2017 | 801 | 7 | 280 | 295 | 37% | pending | pending |
| 2018 | 830 | 6 | 249 | 297 | 36% | pending | pending |
| 2019 | 683 | 5 | 171 | 163 | 24% | pending | pending |
| 2020 | 733 | 5 | 183 | 136 | 19% | pending | pending |
| 2021 | 680 | 2 | 68 | 115 | 17% | pending | pending |
| 2022 | 624 | 3 | 94 | 119 | 19% | pending | pending |
| 2023 | 460 | 3 | 69 | 72 | 16% | pending | pending |
| 2024 | 451 | 3 | 68 | 57 | 13% | pending | pending |
| 2025 | 515 | 0 | 0 | 66 | 13% | pending | pending |
| 2026 (to 10 Nov) | 457 | 2 | 46 | 56 | 12% | pending | pending |
| **Total** | **7,735** | | 1,871 | **2,037** | **26%** | pending | pending |

## Plan 3 review load (for the founder)

- **House: about 2,040 scanned filings** (2,037 counted exactly) out of 7,735 periodic transaction reports. They become `unparsed_filing` drafts in Plan 2 and wait for Plan 3's reading step plus a human check.
- Most of the load is old: 2015 to 2018 hold 1,245 of them (61%). 2024 onward adds about 180 and shrinks as members file electronically.
- Rows per scanned filing were not measured (the one scanned fixture, 8216060, has a single transaction), so the number of rows to read is unknown.
- Senate share: pending.

## Findings that change the plan

1. **The 2012 to 2014 index has almost no PTRs.** The 2012 and 2014 ZIPs list no `P` entries, and 2013 lists 8 (all scanned). The 2014 ZIP lists only 11 entries of any type. Trades from 2012 to 2014 are not reachable through this index, so House coverage effectively starts in 2015. Whether those filings exist elsewhere on the Clerk site is unchecked. For now, treat 2012 to 2014 as a gap to state on the site.
2. **Scanned filings are identifiable from the index alone** (DocID not starting with `2`), so the importer can create the `unparsed_filing` draft without downloading or parsing the PDF.
3. **Two PDF layouts.** The 2016 text PDF uses a table without asset-type codes (`[ST]`) and without row "Subholding" lines. They show `Filing Status: New` and no Cap. Gains column. From about 2020 the rows carry `[ST]`, `[OP]` and so on, plus Subholding, Description and Comments lines. Bonds in 2016 have no ticker and no code, so only the name says they are bonds.
4. **The text layer is not always the page.** In 2016 PDFs the small-caps font makes the extracted text case-mangled: the page shows `ELRC` and `WA01`, the text layer gives `ElRC` and `Wa01`, and `Bay Area Toll Auth` comes out as `Bay area Toll auth`. The parser must uppercase tickers. Trade dates are sometimes not zero-padded (`08/8/2016`).
5. **Owner codes:** `SP` spouse, `JT` joint, `DC` dependent child, blank means the filer. The expected JSON uses `self` for blank.
6. **Amended filings carry no original DocID.** Amended rows say `Filing Status: Amended` (per row) and show a row ID in the ID column (for example `2000105211`), but nothing names the original filing. `amendsDocId` is therefore `null` for every House fixture, and Plan 2 ruling R2-3 (match to existing calls by asset, trade date, kind and owner) is the only way to apply amendments. `RawTrade` has no field for "this row is an amendment", which Task 5 would need. Amended examples found: 20025257 (2024, Carter, 1 row), 20005873 (2016, Peters, 2 rows, odd layout), and the 2025 and 2026 filings 20030594 and 20035042.
7. **Options appear as `[OP]` with the side in the Description** (`Call options; Strike price $225; Expires 06/20/2025`), and the P or S in the type column is the option action (P buys the option, S sells it). Fixture 20025207 holds two bought calls and two sold calls.

## Fixtures (`tests/fixtures/congress/house/`)

| File | Year | Why |
|---|---|---|
| `20005825.pdf` | 2016 | Early text layout; joint and spouse rows; two bond rows with no ticker or code; non-padded dates; small-caps text layer |
| `20025207.pdf` | 2024 | 32 rows over 4 pages with page breaks; joint owner; 2 bought and 2 sold call options; partial sales; wrapped asset names; 7-figure option ranges that wrap onto a second line |
| `8216060.pdf` | 2013 | Scanned paper filing (one rotated page, no text layer); expected result is `scanned: true`, no trades |

Each has a `{DocID}.expected.json` with `{ scanned, amendsDocId, trades[] }`, filled in by hand from the rendered page and cross-checked against the text layer (dates, types and tickers for all 32 rows of 20025207 matched). Notes for Task 3:
- `rowText` is my reading of the row on one line (owner, asset, type, dates, amount, whitespace-collapsed, without the Filing Status, Subholding, Description and Comments lines). Task 3 may normalize whitespace differently; dates, ticker, kind, owner and option are exact.
- In 20005825, the expected `assetName` uses the page's capitalization; the text layer gives mangled case, so compare names case-insensitively or title-case.
- No fixture is an amended filing whose original DocID can be read, because that case does not occur in the House PDFs (finding 6).
