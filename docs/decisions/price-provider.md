# Price provider decision

**Status: PROVISIONAL.** No API keys existed when this was written, so the comparison script could not be run against live data. The choice below rests on each provider's documented coverage. The owner confirms or changes it after running the check (steps at the bottom).

## Provisional choice: EODHD

EODHD covers everything the scorer needs from one source:

- Index levels: `GSPC.INDX` (S&P 500), `NDX.INDX` (Nasdaq-100), `DJI.INDX` (Dow). Target calls ("S&P to 6,000") are scored on raw index levels.
- Delisted US stocks: `TWTR.US`, `ATVI.US`, `FRC.US`.
- Crypto: `BTC-USD.CC`.
- Split- and dividend-adjusted closes in the `adjusted_close` field, which is what returns are computed from.

The alternatives fall short:

- Tiingo has no index levels.
- FRED's SP500 and DJIA series only go back 10 years, so they can't cover history from 2012.
- Polygon's `adjusted=true` is split-adjusted only (no dividend-adjusted close field).

FRED (keyless) is still used for the WTI oil level (`DCOILWTICO`) and the 10-year yield (`DGS10`), which no stock-price vendor needs to supply.

## Check run

`npx tsx scripts/price-provider-check.ts` on 2026-11-10, with no keys in `.env`:

| provider | symbol | data | first date | last date | adjusted field |
|---|---|---|---|---|---|
| Polygon.io | TWTR | no key | - | - | - |
| Polygon.io | ATVI | no key | - | - | - |
| Polygon.io | FRC | no key | - | - | - |
| Polygon.io | META | no key | - | - | - |
| Polygon.io | SPY | no key | - | - | - |
| Polygon.io | Bitcoin | no key | - | - | - |
| EODHD | TWTR | no key | - | - | - |
| EODHD | ATVI | no key | - | - | - |
| EODHD | FRC | no key | - | - | - |
| EODHD | META | no key | - | - | - |
| EODHD | SPY | no key | - | - | - |
| EODHD | Bitcoin | no key | - | - | - |
| Tiingo | TWTR | no key | - | - | - |
| Tiingo | ATVI | no key | - | - | - |
| Tiingo | FRC | no key | - | - | - |
| Tiingo | META | no key | - | - | - |
| Tiingo | SPY | no key | - | - | - |
| Tiingo | Bitcoin | no key | - | - | - |

## Monthly cost

To confirm. The EODHD end-of-day plan is roughly $20/month; verify on eodhd.com before subscribing.

## Steps for the owner

1. Create keys (free or trial is enough) at polygon.io, eodhd.com and tiingo.com.
2. Add three lines to `.env` (never commit this file):
   ```
   POLYGON_API_KEY=...
   EODHD_API_KEY=...
   TIINGO_API_KEY=...
   ```
3. Run `npx tsx --env-file-if-exists=.env scripts/price-provider-check.ts`.
4. Read the table. Every row for the chosen provider should say data "yes", a first date near 2012-01-01 (TWTR starts at its 2013 IPO, ATVI/FRC/META at their own listing dates), a last date near each delisting, and adjusted field "yes".
5. If EODHD passes all six, change the status above to confirmed and note the real monthly price. If not, tell Claude which provider won: the production adapter (`src/prices/providers/eodhd.ts`) and the symbols in `config/assets.yaml` then need swapping.
6. Add `EODHD_API_KEY` and `DATABASE_URL` to `.env`, then `npm run job:load-prices` loads history.
