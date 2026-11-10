# Congress backfill report

**Status (2026-11-10): trial import only.** One month of House filings was imported into a throwaway local database to prove the pipeline end to end. The full import from 2012 has not been run: it waits for the production database, the price key and the decisions listed at the bottom. The Senate is not covered at all yet: senate.gov refuses requests from this network, so that half waits until the project runs from GitHub.

## What was run

```
DATABASE_URL=pglite:.pglite-smoke npm run db:migrate
DATABASE_URL=pglite:.pglite-smoke npm run job:sync-members
DATABASE_URL=pglite:.pglite-smoke npm run job:sync-securities
DATABASE_URL=pglite:.pglite-smoke npm run job:import-congress -- --from 2026-10-01 --to 2026-10-31
```

No scoring was run, because no price key exists yet, so every imported trade is unscored.

## Results: House filings dated 1 to 31 October 2026

| | Count |
|---|---|
| Members of Congress loaded (2012 to today) | 1,146 |
| US stocks and ETFs in the asset list (Nasdaq symbol files plus the 4 configured funds) | 11,627 |
| Filings listed by the House Clerk in the window | 45 |
| Filings that produced trades | 22 |
| Trades stored | 209 (72 buys, 137 sells), by 17 members |
| Whose account | 148 own, 33 spouse, 28 joint |
| Scanned paper filings set aside for the AI reader (Plan 3) | 9 |
| Rows held for review | 3 |
| Rows skipped on purpose | bonds, funds, private companies, one exchange and one other asset type (36 on the main run) |
| Filings not stored because the Internet Archive failed | 1 (retried on every run) |
| Source links with an Internet Archive copy | 223 of 223 |

The remaining filings in the window held only rows that are skipped on purpose (mostly bonds).

The import ran three times. The first run stopped on a dropped connection after 7 filings, which is the intended behaviour for a network failure. The second picked up where it stopped and finished in about 15 minutes. The third ran after two fixes (below) and turned two held rows into trades without duplicating anything.

## Rows held for review

| Row | Why | Verdict |
|---|---|---|
| Pete Sessions, Walt Disney sale dated 2026-10-28 on a filing dated 2026-10-27 | Trade date after the filing date | Correct catch: a typo in the filing. Needs a human decision |
| Gilbert Cisneros, WuXi AppTec (WUXIF) | Not in the stock list | Expected: a foreign share traded over the counter, not on a US exchange |
| Laurel Lee (spouse), Nokia A shares (NOKBF) | Not in the stock list | Expected: same reason |

## What the trial found and fixed

- A representative who still files under his old district number after redistricting (GA06, now GA07) was not matched to his record. Matching now falls back to last name plus state when nobody of that name sits in the filed district.
- Brookfield Renewable Partners (BEP) was missing from the stock list because its listing says "Limited Partnership Units". Such listings are now kept.

Both rows were picked up automatically on the next run.

## Check by hand

The controller compared one filing (Kevin Hern, 20035710, three trades) with the stored rows: owner, ticker, direction, trade date and amount all matched.

The plan asks the owner to check 20 random trades against their filings. Open each link, find the row, and compare the date, ticker, direction and owner. Mark each OK or wrong. All 20 should match; any mismatch is a bug.

| # | Member | Ticker | Direction | Trade date | Owner | Amount | Filing | OK? |
|---|---|---|---|---|---|---|---|---|
| 1 | Maria Elvira Salazar | CVX | Buy | 2026-09-02 | self | $1,001 - $15,000 | [20035562](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035562.pdf), row 5 | |
| 2 | Thomas H. Kean, Jr. | JNJ | Sell | 2026-09-30 | self | $1,001 - $15,000 | [20035591](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035591.pdf), row 3 | |
| 3 | Cleo Fields | NVDA | Buy | 2026-10-01 | self | $1,001 - $15,000 | [20035669](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035669.pdf), row 3 | |
| 4 | Maria Elvira Salazar | GE | Sell | 2026-09-24 | self | $1,001 - $15,000 | [20035562](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035562.pdf), row 18 | |
| 5 | Richard McCormick | BRK.B | Buy | 2026-09-18 | self | $1,001 - $15,000 | [20035651](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035651.pdf), row 1 | |
| 6 | Gilbert Ray Cisneros, Jr. | OXM | Sell | 2026-09-29 | self | $1,001 - $15,000 | [20035622](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035622.pdf), row 38 | |
| 7 | Pete Sessions | PG | Sell | 2026-10-08 | self | $1,001 - $15,000 | [20035563](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035563.pdf), row 22 | |
| 8 | Gilbert Ray Cisneros, Jr. | PTC | Sell | 2026-09-17 | self | $1,001 - $15,000 | [20035622](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035622.pdf), row 40 | |
| 9 | Maria Elvira Salazar | HONA | Sell | 2026-09-24 | self | $1,001 - $15,000 | [20035562](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035562.pdf), row 20 | |
| 10 | Kevin Hern | TXN | Sell | 2026-10-14 | joint | $15,001 - $50,000 | [20035710](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035710.pdf), row 3 | |
| 11 | David J. Taylor | V | Sell | 2026-10-15 | self | $1,001 - $15,000 | [20035727](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035727.pdf), row 8 | |
| 12 | Pete Sessions | AMZN | Sell | 2026-10-02 | spouse | $100,001 - $250,000 | [20035563](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035563.pdf), row 3 | |
| 13 | Pete Sessions | TJX | Sell | 2026-10-02 | spouse | $15,001 - $50,000 | [20035563](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035563.pdf), row 27 | |
| 14 | Maria Elvira Salazar | META | Buy | 2026-09-22 | self | $1,001 - $15,000 | [20035562](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035562.pdf), row 28 | |
| 15 | Kevin Hern | LOW | Sell | 2026-09-17 | joint | $1,001 - $15,000 | [20035588](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035588.pdf), row 13 | |
| 16 | Kevin Hern | NEE | Sell | 2026-10-02 | joint | $15,001 - $50,000 | [20035588](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035588.pdf), row 17 | |
| 17 | Pete Sessions | V | Sell | 2026-10-02 | spouse | $15,001 - $50,000 | [20035563](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035563.pdf), row 30 | |
| 18 | Maria Elvira Salazar | BEP | Sell | 2026-09-24 | self | $1,001 - $15,000 | [20035562](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035562.pdf), row 4 | |
| 19 | Kevin Hern | EMR | Sell | 2026-09-17 | joint | $15,001 - $50,000 | [20035588](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035588.pdf), row 5 | |
| 20 | David J. Taylor | AMGN | Buy | 2026-09-22 | self | $1,001 - $15,000 | [20035549](https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2026/20035549.pdf), row 1 | |

## Before the full import from 2012

1. **Production database and price key** (see `docs/runbook.md`). Scoring needs prices.
2. **Old tickers.** The stock list only knows today's tickers. A 2013 trade in a ticker that now belongs to another company would be attached to the wrong company. Before the full import, the importer should compare the company name on the filing with the name in the list and hold the row for review when they don't match.
3. **Companies that no longer trade** (Twitter, Activision) are not in the free list. Their trades are held for review until the paid price provider's delisted list is loaded.
4. **Time.** About 7,700 House filings since 2012, each fetched at one request per second and saved to the Internet Archive at five seconds or more apiece: plan for several days of running, in yearly batches.
5. **Paper filings.** All 2012 and 2013 House filings, and about a quarter overall, are scans. They wait for Plan 3's reader.
6. **Archive failures.** A filing the Internet Archive keeps refusing is never stored, and the run only prints how many, not which. The job should print the filing IDs and warn when the same one fails for several days.
7. **Senate.** Parked until the project can run from GitHub Actions.
