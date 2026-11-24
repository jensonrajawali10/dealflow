import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { asc, eq, getTableColumns, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { resolveAsset } from '../core/assets';
import { SP500_TRACKERS } from '../core/benchmark';
import type { NotScorableReason } from '../core/types';
import { type Db, getDb } from '../db/client';
import { asset, assetTicker, call, outcome, person, personStats, portfolioDaily, prices } from '../db/schema';
import { loadCalendar, nyDate } from '../prices/calendar';
import { loadPriceLookup } from '../prices/store';
import { DELISTED_AFTER_TRADING_DAYS, lastPriceDate, type PersonScore, scorePerson } from '../scoring/run';
import type { CallInput } from '../scoring/threads';

type CallRow = typeof call.$inferSelect;
/** What scoring reads from a call's asset, worked out once per run. */
type AssetFacts = Pick<CallInput, 'assetType' | 'lastPriceDate' | 'returnProxyAssetId' | 'benchmarkTracker'>;

/** A call without an asset (a claim). */
const NO_ASSET: AssetFacts = { assetType: null, lastPriceDate: null, returnProxyAssetId: null, benchmarkTracker: false };

/**
 * Where a not-scorable reason on a call row comes from. 'stored': given when the call was stored (rule 4, spec
 * 4.4), so scoring takes it as given. 'scored': written by an earlier run of this job, so it is worked out again,
 * since the call may have become scorable (its prices loaded, its thread changed). A reason missing here counts
 * as stored. A full record, so a new reason has to be placed.
 */
const REASON_ORIGIN = {
  vague: 'stored',
  conditional: 'stored',
  untestable: 'stored',
  hold_without_stance: 'scored',
  late_target: 'scored',
  revision: 'scored',
  no_price_data: 'scored',
  same_day_reversal: 'scored',
  closing_trade: 'scored',
  split: 'scored',
  withdrawn: 'stored',
} satisfies Record<NotScorableReason, 'stored' | 'scored'>;

/** Rows per statement: an outcome row binds 16 values, well under the Postgres limit of 65,535 per statement. */
const CHUNK = 1000;

/** An upsert's `set`: every column but `keys` takes the value from the row that was being inserted. */
function fromInserted(table: PgTable, keys: string[]): Record<string, SQL> {
  return Object.fromEntries(
    Object.entries(getTableColumns(table))
      .filter(([name]) => !keys.includes(name))
      .map(([name, column]) => [name, sql.raw(`excluded."${column.name}"`)]),
  );
}
const OUTCOME_SET = fromInserted(outcome, ['id', 'callId']);
const STATS_SET = fromInserted(personStats, ['personId']);

/**
 * The nightly scoring run as of `today` (a New York date): scores every person's calls from the stored calls and
 * prices (src/scoring/run.ts) and stores, for each person:
 * - on each call: status (the verdict), not_scorable_reason, trade_role and reaffirms_call_id;
 * - an outcome row per call, upserted by call_id (open calls too, ruling R5g); a call a reviewer took down is left
 *   out of everything below, and its outcome row is deleted;
 * - their portfolio_daily rows, replaced (removed when they have no portfolio);
 * - their person_stats row, upserted.
 * Calls, assets and prices are loaded once, and each person is written in one transaction. Running it again on the
 * same data changes nothing, price_gap_log included.
 * With no trading day up to `today` (no SPY price loaded yet) it throws before scoring anyone.
 * Assets: a return proxy (R5b), the S&P 500 tracker flag for any ticker the asset has had (R5f, R5f-b), and a last
 * price date for one that stopped trading: its delisting date, or a gap of more than 10 trading days, which is logged.
 * A person whose portfolio meets corrupt prices is logged and stored without one. Any other error is logged and the
 * run goes on to the next person; at the end it throws, naming everyone who was not stored.
 */
export async function scoreAll(db: Db, today: string): Promise<{ calls: number; people: number }> {
  const cal = await loadCalendar(db, today);
  if (cal.lastDay() === null) {
    throw new Error(`scoreAll: no prices loaded up to ${today}: run the price job first (npm run job:load-prices)`);
  }
  const spy = await resolveAsset(db, { ticker: 'SPY', on: today });
  if (!spy) throw new Error(`scoreAll: SPY asset not found on ${today}`);
  const people = await db.select().from(person).orderBy(asc(person.id));
  // A taken-down call does not exist for the scorer: it is not read, and the outcome of an earlier run is deleted.
  const callRows = await db.select().from(call).where(isNull(call.takenDownAt)).orderBy(asc(call.id));
  await db.delete(outcome).where(inArray(outcome.callId, db.select({ id: call.id }).from(call).where(isNotNull(call.takenDownAt))));
  const assets = new Map((await db.select().from(asset)).map((a) => [a.id, a]));

  const called = [...new Set(callRows.flatMap((c) => (c.assetId === null ? [] : [c.assetId])))];
  const proxies = called.flatMap((id) => assets.get(id)?.returnProxyAssetId ?? []);
  const lookup = await loadPriceLookup(db, [...new Set([spy.id, ...called, ...proxies])]);
  const lastStored = await lastStoredPrices(db, called);
  const trackers = await trackerAssets(db);
  const facts = new Map<number, AssetFacts>();
  for (const id of called) {
    const a = assets.get(id);
    if (!a) continue;
    const { date, inferred } = lastPriceDate(a.delistedOn, lastStored.get(id) ?? null, cal);
    if (inferred) {
      console.warn(
        `scoreAll: asset ${a.id} (${a.name}) has no price after ${date}, more than ${DELISTED_AFTER_TRADING_DAYS} ` +
          `trading days before the latest close (${cal.lastDay()}); scored as delisted on ${date}`,
      );
    }
    facts.set(id, {
      assetType: a.type,
      lastPriceDate: date,
      returnProxyAssetId: a.returnProxyAssetId,
      benchmarkTracker: isTracker(a.ticker) || trackers.has(id),
    });
  }

  const callsOf = new Map<number, CallRow[]>();
  for (const c of callRows) {
    const own = callsOf.get(c.personId);
    if (own) own.push(c);
    else callsOf.set(c.personId, [c]);
  }
  const market = { prices: lookup, cal, spyAssetId: spy.id, today };
  let calls = 0;
  let stored = 0;
  const failed: number[] = [];
  for (const p of people) {
    const rows = callsOf.get(p.id) ?? [];
    try {
      const inputs = rows.map((c) => toCallInput(c, (c.assetId !== null && facts.get(c.assetId)) || NO_ASSET));
      const score = scorePerson(p.id, p.group, inputs, market);
      if (score.portfolioError) {
        console.error(`scoreAll: person ${p.id} (${p.slug}) stored without a portfolio: ${score.portfolioError.message}`);
      }
      await writePerson(db, p.id, rows, score);
      calls += rows.length;
      stored++;
    } catch (err) {
      console.error(`scoreAll: person ${p.id} (${p.slug}) not stored:`, err);
      failed.push(p.id);
    }
  }
  await lookup.flush();
  if (failed.length > 0) {
    throw new Error(
      `scoreAll: ${failed.length} of ${people.length} people failed (ids ${failed.join(', ')}); everyone else was stored`,
    );
  }
  return { calls, people: stored };
}

/** Each asset's latest stored price date (assets without prices are absent). */
async function lastStoredPrices(db: Db, assetIds: number[]): Promise<Map<number, string>> {
  if (assetIds.length === 0) return new Map();
  const rows = await db
    .select({ assetId: prices.assetId, last: sql<string>`max(${prices.date})`.mapWith(prices.date) })
    .from(prices)
    .where(inArray(prices.assetId, assetIds))
    .groupBy(prices.assetId);
  return new Map(rows.map((r) => [r.assetId, r.last]));
}

const isTracker = (ticker: string | null) => ticker !== null && SP500_TRACKERS.includes(ticker.toUpperCase());

/** The assets that have had an S&P 500 tracker's ticker at any time (asset_ticker), such as SPLG, now SPYM. */
async function trackerAssets(db: Db): Promise<Set<number>> {
  const rows = await db.select({ assetId: assetTicker.assetId, ticker: assetTicker.ticker }).from(assetTicker);
  return new Set(rows.filter((r) => isTracker(r.ticker)).map((r) => r.assetId));
}

/** A call row as scoring reads it. A target's direction is set later from its level (scorePerson). */
function toCallInput(c: CallRow, a: AssetFacts): CallInput {
  const reason = c.notScorableReason;
  return {
    ...a,
    id: c.id,
    personId: c.personId,
    assetId: c.assetId,
    type: c.type,
    direction: c.direction,
    madeAt: c.madeAt,
    tradeDate: c.tradeDate ?? undefined,
    targetValue: c.targetValue ?? undefined,
    deadline: c.deadline ?? undefined,
    resolution: c.resolution === null ? null : c.resolution ? 'true' : 'false',
    deadlineMoved: c.deadlineMoved,
    notScorableReason: reason !== null && REASON_ORIGIN[reason] !== 'scored' ? reason : undefined,
  };
}

/**
 * Stores one person's results in one transaction (see scoreAll). Only the call rows that change are updated, a
 * chunk of them per statement.
 */
async function writePerson(db: Db, personId: number, rows: CallRow[], s: PersonScore): Promise<void> {
  const before = new Map(rows.map((r) => [r.id, r]));
  const changed = s.outcomes.flatMap((o) => {
    const a = s.annotations.get(o.callId);
    const next = {
      id: o.callId,
      status: o.verdict,
      notScorableReason: o.notScorableReason ?? null,
      tradeRole: a?.tradeRole ?? null,
      reaffirmsCallId: a?.reaffirmsCallId ?? null,
    };
    const old = before.get(o.callId);
    const same =
      old?.status === next.status &&
      old.notScorableReason === next.notScorableReason &&
      old.tradeRole === next.tradeRole &&
      old.reaffirmsCallId === next.reaffirmsCallId;
    return same ? [] : [next];
  });
  await db.transaction(async (tx) => {
    for (const chunk of chunks(changed)) {
      const values = sql.join(
        chunk.map((c) => sql`(${c.id}::integer, ${c.status}::text, ${c.notScorableReason}::text, ${c.tradeRole}::text, ${c.reaffirmsCallId}::integer)`),
        sql`, `,
      );
      await tx.execute(sql`
        update ${call} set
          ${sql.identifier(call.status.name)} = v.status,
          ${sql.identifier(call.notScorableReason.name)} = v.reason,
          ${sql.identifier(call.tradeRole.name)} = v.role,
          ${sql.identifier(call.reaffirmsCallId.name)} = v.reaffirms
        from (values ${values}) as v(id, status, reason, role, reaffirms)
        where ${call.id} = v.id`);
    }
    for (const chunk of chunks(s.outcomes)) {
      await tx
        .insert(outcome)
        .values(chunk.map((o) => ({ ...o, notScorableReason: o.notScorableReason ?? null })))
        .onConflictDoUpdate({ target: outcome.callId, set: OUTCOME_SET });
    }
    await tx.delete(portfolioDaily).where(eq(portfolioDaily.personId, personId));
    for (const chunk of chunks(s.portfolio?.days ?? [])) {
      await tx.insert(portfolioDaily).values(chunk.map((d) => ({ personId, ...d })));
    }
    await tx.insert(personStats).values(s.stats).onConflictDoUpdate({ target: personStats.personId, set: STATS_SET });
  });
}

function chunks<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

async function main() {
  const today = nyDate(new Date());
  const { calls, people } = await scoreAll(getDb(), today);
  console.log(`Scored ${calls} calls for ${people} people as of ${today}`);
}

/**
 * Whether node was started with this file (npm run job:score-all), not a test that imports scoreAll. Node gives an
 * entry script its real path as import.meta.url, so argv[1] is resolved through any symlinks before comparing: a
 * wrong "no" would end the nightly run with exit code 0 and nothing scored.
 */
function isScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false; // argv[1] is no file on disk, so it is not this one
  }
}

if (isScript()) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
