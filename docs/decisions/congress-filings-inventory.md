# Congress filings inventory (House half)

Date: 2026-11-10. Script: `npx tsx scripts/congress-inventory.ts` (re-runnable; caches the public files in the git-ignored `.cache/congress/`, always fetches the current year's lists again, and `--refresh` fetches every year's lists again).
Source: House Clerk public files and search (`disclosures-clerk.house.gov`), at most about 1 request per second, User-Agent `dealflow-research/0.1`.

## Senate: pending the owner's OK to accept the eFD agreement

The Senate eFD site requires accepting a legal agreement on how the reports may be used. Only the owner can accept it, and he has not. No request has been made to `efdsearch.senate.gov` and no code submits that agreement. The Senate columns below say "pending", and so does the Senate share of the Plan 3 review load.

## How to list the House PTRs (for Task 3's `listHouseFilings`)

Two public lists exist. Neither is complete on its own.

1. **Yearly ZIP index.** `GET https://disclosures-clerk.house.gov/public_disc/financial-pdfs/{YEAR}FD.zip` holds `{YEAR}FD.xml`. PTRs are the `<Member>` entries with `<FilingType>P</FilingType>`, each with `DocID`, `Last`, `First`, `StateDst` and `FilingDate`. `{YEAR}` is the filing year the Clerk assigns, so a PTR filed in January can sit in the previous year's index.
2. **Clerk search.** `POST https://disclosures-clerk.house.gov/FinancialDisclosure/ViewMemberSearchResult` with the form body `FilingYear={YEAR}` (`application/x-www-form-urlencoded`; no token or cookie needed; a GET answers 405). It returns an HTML table of every member filing of that year with four columns: Name (a link to the PDF), Office, Filing Year and Filing.
   - PTRs are the rows whose Filing is `PTR Original` or `PTR Amendment`, linking to `public_disc/ptr-pdfs/{YEAR}/{DocID}.pdf`. Skip `PTR Waiver` rows: they link to `financial-pdfs/` and hold no transactions.
   - The table has **no filing date**.
   - Names look like `BENISHEK, HON. DAN` (2012-2013) or `Andrews, Mr.. Robert E.` (2014 on). Office is `MI01` or `Former Member (NJ01)`.

What each list holds (run of 2026-11-10 with `--refresh`, which fetched every year's ZIP and search again):

| Filing year | ZIP index PTRs | Search PTRs | Merged by DocID |
|---|---|---|---|
| 2012 | 0 | 197 (190 original, 7 amendments) | 197 |
| 2013 | 8, all filed in 2014 | 786 (713 original, 73 amendments) | 786 |
| 2014 | 708, the same DocIDs as the search, each with a filing date (667 in 2014, 41 in 2015) | 708 | 708 |
| 2015 to 2025 | the same DocIDs as the search, plus one only in the ZIP in each of 2022, 2023 and 2025 (8218652, 8219483, 20029046) | | |
| 2026 | 457 | 460: three are not in the ZIP yet | 460 |

The Clerk rebuilds the yearly ZIPs, and a build can be incomplete. 2014's build of 7 Nov 2026 held 11 filings and no PTR; its build of 9 Nov holds 2,788 filings, 708 of them PTRs. On 9 Nov at 22:42 UTC, just before the `--refresh` run, the 2012-2024 ZIPs carried `Last-Modified: Mon, 09 Nov 2026 14:00 GMT` and 2025-2026 carried 6 Nov. Apart from 2014, every ZIP held the same content as the copy cached earlier that day.

So `listHouseFilings` merges the search into every year's list, with each DocID once (ruling R2-13b). That is the rule, not an option: the search is the only list for 2012 and 2013, it holds new filings before the ZIP does, and it keeps a truncated ZIP build from dropping filings. A filing in both lists keeps the ZIP's names, district and filing date, and takes the search's `PTR Amendment` label.

The filing date that `listHouseFilings` returns:
- the ZIP's `FilingDate`, when the DocID is in the ZIP: every PTR of 2014 to 2025, 2013's 8 and 457 of 2026's 460;
- null for a filing that only the search lists, because the search has no filing date.

Where the date of a filing that only the search lists can be read (`listHouseFilings` downloads no PDF, so it reads neither):
- for an electronic PTR (a filing newer than the ZIP, or one a truncated build dropped), the PDF's last line `Digitally Signed: <name> , MM/DD/YYYY`. It equals the ZIP's `FilingDate` in all 337 electronic PTRs compared, 13 of them from 2014;
- for a scanned PTR (the 975 of 2012-2013: all 197 of 2012 and 778 of 2013's 786; also a paper filing newer than the ZIP, such as 9116399 in 2026), only the image shows it, so Plan 3 reads it.

The 80 amendments of 2012-2013 are separate scanned filings. Only the search's `PTR Amendment` label marks them, because `parseHousePtr` gets no text from a scan.

## Scanned filings: the DocID rule

`isPaperDocId` (`src/congress/docid.ts`): an electronic filing has an 8-digit DocID starting with `2` (from 20000022 in 2014). Every other DocID is a paper filing that the Clerk posts as a scanned image with no text layer: the 7-digit IDs starting with 8 or 9, and the 7-digit `2000xxx` IDs that all 2012-2013 PTRs have.

Evidence: the script samples 20 PDFs per year, evenly spaced through the merged list. **300 sampled (105 paper, 195 electronic), 0 misses**: every paper PDF had under 200 characters of text (image only) and every electronic one had text. Each year's sample held paper filings except 2025 (0 of 20). So the importer can make the `unparsed_filing` draft from the DocID alone, without downloading the PDF.

## House table

"House PTRs" is both lists merged by DocID. "Paper DocIDs (exact)" counts the whole list with the DocID rule; the sample column is the check on that rule.

| Year | House PTRs | Paper DocIDs (exact) | Scanned share | Sample: scanned | Senate electronic | Senate paper |
|---|---|---|---|---|---|---|
| 2012 | 197 | 197 | 100% | 20 of 20 | pending | pending |
| 2013 | 786 | 786 | 100% | 20 of 20 | pending | pending |
| 2014 | 708 | 423 | 59.7% | 12 of 20 | pending | pending |
| 2015 | 728 | 338 | 46.4% | 8 of 20 | pending | pending |
| 2016 | 765 | 315 | 41.2% | 9 of 20 | pending | pending |
| 2017 | 801 | 295 | 36.8% | 7 of 20 | pending | pending |
| 2018 | 830 | 297 | 35.8% | 6 of 20 | pending | pending |
| 2019 | 683 | 163 | 23.9% | 5 of 20 | pending | pending |
| 2020 | 733 | 136 | 18.6% | 5 of 20 | pending | pending |
| 2021 | 680 | 115 | 16.9% | 2 of 20 | pending | pending |
| 2022 | 624 | 119 | 19.1% | 3 of 20 | pending | pending |
| 2023 | 460 | 72 | 15.7% | 3 of 20 | pending | pending |
| 2024 | 451 | 57 | 12.6% | 3 of 20 | pending | pending |
| 2025 | 515 | 66 | 12.8% | 0 of 20 | pending | pending |
| 2026 (to 10 Nov) | 460 | 57 | 12.4% | 2 of 20 | pending | pending |
| **Total** | **9,421** | **3,436** | **36.5%** | 105 of 300 | pending | pending |

## Plan 3 review load (for the founder)

- **House: 3,436 scanned filings** out of 9,421 periodic transaction reports. They become `unparsed_filing` drafts in Plan 2 and wait for Plan 3's reading step plus a human check.
- 2012 to 2014 hold 1,406 of them: every one of the 983 PTRs of 2012-2013, and 423 of 2014's 708. 2015 to 2018 add 1,245. Since 2024 the paper share has stayed flat at 12.4-12.8% (57 in 2024, 66 in 2025, 57 in 2026 to 10 Nov).
- So before 2015 the House import yields mostly drafts, and few scored calls until Plan 3 reads them.
- Rows per scanned filing were not measured, so the number of rows to read is unknown.
- Senate share: pending.

## PDF text layouts (Task 3 must parse three)

Every electronic PTR has the columns ID, Owner, Asset, Transaction Type, Date, Notification Date and Amount. The text layer comes in three layouts, by filing date (287 electronic PTRs from 2014 to 2026 examined):

| Layout | Filed | Fixtures | Text layer |
|---|---|---|---|
| A | Jan 2014 to early Apr 2018 | 20005825, 20007120 | No asset-type codes and no Cap. Gains column. A small-caps font changes letter case in the text layer: labels (`F IlINg S TaTuS : New`), tickers (`(ElRC)`), owner and type codes (`sP`, `s`), names (`Bay area Toll auth`). The day is often not zero-padded (`08/8/2016`). |
| B | late Apr 2018 to early Mar 2022 | 20012572 | Adds `[XX]` asset-type codes, often case-damaged (`[sT]`, `[Cs]`, `[gs]`), and the Cap. Gains > $200? column: each row has the checkbox glyph letters `g f e d c` (plus `b` when ticked) in that column, a few points below the row's first line. Same small-caps damage as A, the status value included (`: amended` in 20009370). Dates zero-padded. |
| C | from Apr 2022 | 20025207, 20023441 | Small-caps labels come out as their first letter followed by NUL characters: `F\0\0\0\0\0 S\0\0\0\0\0: New` (Filing Status), `S\0\0\0\0\0\0\0\0\0 O\0:` (Subholding Of), `D\0\0\0\0\0\0\0\0\0\0:` (Description), `C\0\0\0\0\0\0\0:` (Comments), `L\0\0\0\0\0\0\0:` (Location). Row text keeps its real case. The Cap. Gains checkbox is a drawing, not text. |

True of all three:
- Asset names wrap over two or three lines. The `[XX]` code can sit alone on the last line, and the amount can wrap too (`$15,001 -` / `$50,000`).
- Wrapped lines can hold dates (`10/10/2079 Dtd 10/10/2019` in a bond name in 20012572), so a row starts only where the Date column holds a date. Both dates can be one text item (`08/29/2016 08/29/2016`).
- At a page break the header repeats, and the previous row's Subholding or Description line can continue under it (pages 2 and 3 of 20012572).
- Type is `P`, `S`, `S (partial)` or `E` (exchange). Owner is `SP`, `JT`, `DC` or blank (the filer: `self`).
- Options: in layouts B and C, `[OP]` plus a Description such as `Call options; Strike price $225; Expires 06/20/2025` or `13 SPY Puts strike price $440 expire 1/19/2024`. In layout A there is no code: an option shows only in the asset name, as in `S&P 500 DEC 16 1900 PUT` (20006034). The word alone proves nothing: bond names contain `CALL MAKE WHOLE` (20025891).
- Not seen in the fixtures: an exact amount instead of a range (`$465.75`, 20016432), `Spouse/DC Over $1,000,000` (20005873), and a parenthesis that is no ticker (`i(X) Net Zero PLC [OI]`, 20020973). The ticker is the parenthesized group that ends the asset name (but see the CUSIP case under Fixtures).

## Findings that change the plan

1. **Coverage starts in 2012, but through the search.** The yearly ZIPs miss 2012 and 2013, and a ZIP build can be truncated (2014's held no PTR for a time), so the search is merged into every year's list (above). Before 2015 most filings are scans.
2. **Scanned filings are known from the DocID alone** (the rule above).
3. **A row's Filing Status is New, Amended or Deleted, and nothing names the original filing.** An amended row says `Filing Status: Amended` (the value can be lowercase in layout B) and shows a 10-digit row ID in the ID column (`2000018248`), but nothing names the original filing. So `amendsDocId` is null for every House PTR, and ruling R2-3 (match existing calls by asset, trade date, kind and owner) is the only way to apply an amendment; ruling R2-8 adds the per-row and per-filing `amended` flags. Amended examples: 20007120 (2017, fixture), 20009370 (2018), 20025257 (2024), 20030594 (2025), 20035042 (2026), 20005873 (2016, two bond rows).
   - **Deleted rows.** `Filing Status: Deleted` withdraws a transaction reported earlier. 20021509 (Dean Phillips, filed 08/13/2022, layout C; `PTR Original` in the search, like every PTR from 2014 on, and FilingType `P` in the ZIP) has one row: `2000075320 | Abbott Laboratories (ABT) [ST] | P | 01/05/2021 | 02/08/2021 | $1,001 - $15,000`, with `Filing Status: Deleted`, `Subholding Of: - Trust 1` and a row ID. It withdraws one of two identical ABT purchase rows in his PTR 20018175 (filed 02/13/2021), the one under Trust 1. R2-8's boolean `amended` cannot express this. A parser that knows only New and Amended returns the row as an ordinary purchase, and Task 5 would add a third bullish ABT call (`house:20021509:0`) to the two from 20018175, where the filer now reports one. Ruling R2-12 settled it: every row carries `status: new | amended | deleted`, read from its Filing Status, and `amended` is true only for `amended`. A deleted row adds no call; Task 5 withdraws one matching call found by the R2-3 key (which matches both 20018175 rows; withdrawing either leaves the one still reported). 20021509 is the one-row fixture that pins it.
   - **A row ID does not by itself mean Amended.** In the 337 electronic PTRs downloaded so far (script samples and the layout survey), rows are New (3,224), Amended (8, in 7 filings) or Deleted (1, only in 20021509). Every Amended and Deleted row has a row ID and no New row has one, so the status, not the ID, tells the two apart.
4. **Owner codes:** `SP` spouse, `JT` joint, `DC` dependent child, blank is the filer (`self`).
5. **Options:** `[OP]` with the side in the Description; P or S in the type column buys or sells the option.

## Asset type codes: what the importer does with each (Task 5)

Only stocks and ETFs become calls. `skipReason` in `src/congress/normalize.ts` decides from the row's `[XX]` code first; the asset table (`resolveAsset`) decides the rest. The codes and their meanings are the House Clerk's list (`https://fd.house.gov/reference/asset-type-codes.aspx`, 48 codes, read on 2026-11-10). The filings examined above use ST, OP, CS, GS, OT, OI, CT and EF; the other codes in the table were not seen in them.

| Code | Clerk's meaning | Importer |
|---|---|---|
| `ST` | Stocks, ADRs included | Goes on to the asset table |
| `EF` | Exchange-traded funds | Goes on to the asset table |
| `OP` | Options | A bought call or put is a call on the underlying asset, which goes on to the asset table. A sold option is skipped (`option_written`). No single side named: draft `unclear_option` |
| `CS`, `GS`, `AB` | Corporate securities (bonds and notes), government securities and agency debt, asset-backed securities | Skipped: `bond` |
| `MF`, `HE`, `HN` | Mutual funds, hedge funds and private equity funds | Skipped: `fund` |
| `CT` | Cryptocurrency | Skipped: `crypto`, with a ticker or not |
| `PS`, `OI`, `OL` | Stock (not publicly traded), ownership interest (holding investments), ownership interest (engaged in a trade or business) | Skipped: `private_company` |
| `OT`, `RE` | Other, real estate investment trusts | The asset table decides: an asset it knows as a stock or an ETF makes the row a call; any other row is skipped as `other_asset_type`, not drafted |
| any other code (`ET`, `RS`, `RP`, ...) | Exchange-traded notes, restricted stock units, real property and the rest of the list | Skipped: `other_asset_type` |
| no code (layout A) | | The asset table decides. A name that says PUT or CALL (as a word, any case) makes the row a draft `unclear_option`: an option shows only there |

On the asset table: an asset found there as a stock or an ETF makes the row a call. One found as anything else is skipped (`crypto`, else `other_asset_type`). One not found makes the row a draft with reason `unresolved_asset` (an `[OT]` or `[RE]` row is skipped instead); the importer creates no assets. A later run reads such a draft's filing again, so the row becomes a call once the asset is added.

A row whose asset was found by its ticker is also checked against the filing's company name: the asset table's ticker rows carry no dates, so a ticker a different company took over since resolves to today's company. When the filing's name and the asset's name share no significant word (src/congress/names.ts), the row becomes an `asset_name_mismatch` draft for a person to decide. An asset found by name is not checked.

Known losses of this table:
- An ETF filed as `[OT]` (20017260) or a listed REIT filed as `[RE]` becomes a call only when the asset table knows it; unlike an `[ST]` row it is skipped, not drafted, when the table does not. The import summary counts those under `other_asset_type`.
- A layout A bond has no code and no ticker, so it becomes an `unresolved_asset` draft, not a `bond` skip (two rows in 20005825); one whose name says CALL (`CALL MAKE WHOLE`) becomes an `unclear_option` draft.

## Fixtures (`tests/fixtures/congress/house/`)

| File | Filed | Layout | Why |
|---|---|---|---|
| `20005825.pdf` | 2016 | A | Joint and spouse rows; two bonds with no ticker or code; day not zero-padded; case-damaged text (`(ElRC)`) |
| `20007120.pdf` | 2017 | A | Amended row with a row ID; an exchange (`E`); blank owner |
| `20010021.pdf` | 2018 | B | Five rows of a dependent child (`DC`); a code alone on a line; amounts that wrap |
| `20012572.pdf` | 2019 | B | 15 rows over 3 pages, blank owner; `(BRK.B)`; case-damaged tickers and codes (`(sCHW) [sT]`, `[Cs]`, `[gs]`); bonds with no ticker and dates inside the name; codes alone on a line; Subholding and Description lines continued after page breaks |
| `20021509.pdf` | 2022 | C | One row with `Filing Status: Deleted` and a row ID (finding 3) |
| `20023441.pdf` | 2023 | C | Blank owner; a put bought and a put sold (`[OP]` on SPY); a name over three lines |
| `20025207.pdf` | 2024 | C | 32 rows over 4 pages, joint owner; 2 bought and 2 sold call options; partial sales; 7-figure option amounts that wrap |
| `20034315.pdf` | 2026 | C | One Treasury note whose name ends with its CUSIP, `(91282CGJ4) [GS]`: no ticker |
| `8216060.pdf` | 2013 | scan | Paper filing (one rotated page, no text layer): `scanned: true`, no trades |

Cases with no real example in the fixtures:
- **ETF without a ticker.** Seen only in a 9-page filing, too long to fill by hand: 20017260 (2020, layout B) lists `IShares MSCI EM ESg Optimized [OT]` and `IShares Trust MSCI EAFE ESg Optimized [OT]`, with no ticker and the Description `ETF`. None of the 287 electronic PTRs examined used the `[EF]` code; the other ETFs carried a ticker, sometimes wrapped onto the next line (`(VdC) [ST]` in 20012439).
- **Options in layout A.** No `[OP]` code exists there, so an option shows only in the asset name (`S&P 500 DEC 16 1900 PUT`, 20006034) and parses as a plain row with no ticker and `option: null`. The same holds for options filed under another code (`TLT NoV 16 111 PUT [oT]`, 20010834).
- **Preferred-share symbols.** `(SCHW$D)`, `(T$A)`, `(RF$E)`, `(CADE$A)` and `(CPE$a)` (20022986, 20034815, 20034114, 20001273) are not ticker-shaped, so `ticker` is null, as for a CUSIP.
- **An exact amount or `Spouse/DC Over $1,000,000`** in the Amount column (20010513, 20018152): `amountRange` is that text.

A CUSIP where the ticker goes: Treasury notes in 2026 filings end the asset name with their CUSIP in parentheses (20034315, the fixture; also 20033945, 20034133, 20034473, 20034740). Elsewhere CUSIPs appear only in Description lines (20009556, 20011020, 20025891). A group that is not ticker-shaped (one to five letters, optionally a dot and a class letter) gives no ticker.

Each `{DocID}.expected.json` is the exact `ParsedFiling` that `parseHousePtr` must return: `{ scanned, amended, amendsDocId, trades[] }`, with `status` and `amended` on each trade too (rulings R2-8 and R2-12; the filing is amended when any row is) and `amendsDocId` always null. The rules:
- `assetName` and `rowText` are the text layer's content with whitespace collapsed and case not repaired (ruling R2-11).
  - `assetName` is the Asset column's text over all its lines, without the `[XX]` code.
  - `rowText` is the owner code, the Asset column's text with its code, the type, both dates and the amount, in that order, each as in the text layer, joined by single spaces. It leaves out the ID and Cap. Gains columns and the Filing Status, Subholding, Description, Comments and Location lines. An `[OP]` row's `rowText` ends with its Description text (ruling R2-9).
- Scored fields are normalized:
  - `ticker` is the parenthesized group ending the asset name, uppercased (`(sCHW)` gives `SCHW`; `(BRK.B)` keeps its dot), or null;
  - `assetTypeCode` is uppercased (`[sT]` gives `ST`), null in layout A;
  - dates are `YYYY-MM-DD`;
  - `owner` maps `SP`, `JT`, `DC`, blank to spouse, joint, dependent, self, whatever the code's case; any other text in the Owner column makes `parseHousePtr` throw;
  - `kind` maps `P`, `S`, `S (partial)`, `E` to purchase, sale, partial_sale, exchange;
  - `option`, for `[OP]` rows, takes the side (call or put) from the Description and the action from the type (P buy, S sell). When the Description names both sides or neither, `option` is null and `assetTypeCode` stays `OP`.
- `amountRange` is the Amount column's text, whitespace collapsed. `rowIndex` counts rows in PDF order from 0.
- A trade's `status` is its Filing Status (`new`, `amended` or `deleted`), and `amended` is true only when the status is `amended`. Neither is inferred from the row ID, which Deleted rows carry too.

Every fixture was checked against its rendered pages, and field by field against a separate reading of the text layer. Descriptions are free text, so a future option row's Description can contain a period, such as `Exp. 11/16/18` in 20010719; Task 5's 2-sentence excerpt check should expect that.
