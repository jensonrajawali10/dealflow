/**
 * Loads made-up demo data, every name labeled "Demo", for the dev server and the end-to-end tests. Never for
 * production: it refuses a DATABASE_URL that isn't `pglite:` unless run with --demo, and it fills only an empty
 * database. --fresh deletes the PGlite folder first (only a relative folder named .pglite*, see demo-guard.ts).
 *
 *   DATABASE_URL=pglite:.pglite-demo npx tsx scripts/seed-demo.ts --fresh
 *   DATABASE_URL=pglite:.pglite-demo npx next dev        then open http://localhost:3000/people/dana-demo
 *
 * It also loads a review queue for the admin pages: one demo job, waiting for review, with sampled drafts of Quinn Demo
 * (a made-up member of Congress, so the review publishes without being on config/people.yaml); a second, clean job with
 * one sampled draft and two unsampled ones of Robin Demo, which publish when the sample is judged; importer drafts and
 * an unparsed filing, and a paused ceo 2024 job that skipped two people whose page search kept failing. For the claims and flags pages it adds Avery Demo (a made-up CEO, left out of the scorer's tables
 * so the boards stay as they are): two claims past their deadline with no result, one claim still before its deadline,
 * and flags on three other claims (two open, one dismissed).
 *
 * Calls and their sources go in through insertCall and updateCall, like real ones. The scorer's tables (call status,
 * outcome, portfolio_daily, person_stats) are written directly, computed from the made-up prices below, so the demo
 * needs no scoring run.
 */
import { rmSync } from 'node:fs';
import { freshFolder } from './demo-guard';
import { addDays, addMonths, format, parseISO } from 'date-fns';
import { count, eq } from 'drizzle-orm';
import { insertCall, updateCall, type NewSource } from '../src/core/calls';
import { insertDraft } from '../src/core/drafts';
import type { Direction, NotScorableReason } from '../src/core/types';
import { getDb, migrate, type Db } from '../src/db/client';
import { asset, assetTicker, call, draft, flag, job, outcome, person, personStats, portfolioDaily, prices, source } from '../src/db/schema';
import { Calendar } from '../src/prices/calendar';
import type { PriceLookup } from '../src/prices/store';
import { buildPortfolio, type PortfolioResult } from '../src/scoring/portfolio';
import { wilsonLowerBound } from '../src/scoring/stats';
import type { Position } from '../src/scoring/threads';

/** The last made-up close: open calls are measured to it. */
const TODAY = '2026-11-06';
const FIRST_DAY = '2023-11-01';
const ARGS = ['--fresh', '--demo'];

type AssetKey = 'spy' | 'motors' | 'foods' | 'index';
type OutcomeRow = typeof outcome.$inferInsert;

const ASSETS: Record<AssetKey, typeof asset.$inferInsert> = {
  spy: { slug: 'demo-spy', ticker: 'SPY', name: 'SPDR S&P 500 ETF (demo prices)', type: 'etf' },
  motors: { slug: 'demo-motors', ticker: 'DMOT', name: 'Demo Motors', type: 'stock' },
  foods: { slug: 'demo-foods', ticker: 'DFOO', name: 'Demo Foods', type: 'stock' },
  index: { slug: 'demo-500', name: 'Demo 500 index', type: 'index' },
};

/** Made-up closes: straight lines (in log terms) between these points, plus a small wiggle. The index is SPY × 10.6. */
const PATHS: Record<Exclude<AssetKey, 'index'>, [string, number][]> = {
  spy: [
    ['2023-11-01', 450],
    ['2024-01-11', 470],
    ['2025-01-10', 540],
    ['2025-03-04', 535],
    ['2026-03-04', 580],
    ['2026-06-02', 590],
    ['2026-11-06', 615],
  ],
  motors: [
    ['2023-11-01', 95],
    ['2024-01-11', 100],
    ['2024-06-03', 112],
    ['2025-01-10', 136],
    ['2025-03-04', 140],
    ['2026-03-04', 121],
    ['2026-06-02', 118],
    ['2026-11-06', 127],
  ],
  foods: [
    ['2023-11-01', 41],
    ['2024-02-06', 40],
    ['2025-02-06', 58],
    ['2025-05-13', 56],
    ['2026-11-06', 61],
  ],
};
const INDEX_PER_SPY = 10.6;
const WIGGLE_PHASE: Record<Exclude<AssetKey, 'index'>, number> = { spy: 0, motors: 1.3, foods: 2.6 };

const PEOPLE = {
  dana: { slug: 'dana-demo', name: 'Dana Demo', group: 'tv', role: 'Demo TV host', organization: 'Demo Network' },
  sam: { slug: 'sam-demo', name: 'Sam Demo', group: 'strategist', role: 'Demo chief strategist', organization: 'Demo Bank' },
  riley: { slug: 'riley-demo', name: 'Riley Demo', group: 'tv', role: 'Demo show guest', organization: 'Demo Network' },
  // The people who clear the leaderboard minimums: 20+ closed calls over 2+ years (Morgan, Jordan), and 20+ resolved claims (Casey).
  morgan: { slug: 'morgan-demo', name: 'Morgan Demo', group: 'tv', role: 'Demo market commentator', organization: 'Demo Network' },
  jordan: { slug: 'jordan-demo', name: 'Jordan Demo', group: 'tv', role: 'Demo stock picker', organization: 'Demo Network' },
  casey: { slug: 'casey-demo', name: 'Casey Demo', group: 'ceo', role: 'Demo chief executive', organization: 'Demo Motors' },
} satisfies Record<string, typeof person.$inferInsert>;
type PersonKey = keyof typeof PEOPLE;

type DemoCall = {
  key: string;
  person: PersonKey;
  /** Absent for a CEO's claim. */
  asset?: AssetKey;
  day: string;
  quote: string;
  /** A CEO's yes/no claim, resolved by a reviewer after its deadline. */
  claim?: { text: string; test: string; topic: string; deadline: string; resolved: boolean };
  direction?: Direction;
  target?: { value: number; deadline: string };
  /** Known when the call is stored (rule 4). */
  notScorable?: NotScorableReason;
  /** Found by the scorer. */
  scorerNotScorable?: NotScorableReason;
  /** A "still a buy": scored on the call it reaffirms (ruling R5d). */
  reaffirms?: string;
  brokenLink?: boolean;
};

const CALLS: DemoCall[] = [
  { key: 'motorsBuy', person: 'dana', asset: 'motors', day: '2024-01-10', direction: 'bullish', quote: 'Demo quote: Demo Motors is a buy here.' },
  { key: 'foodsSell', person: 'dana', asset: 'foods', day: '2024-02-05', direction: 'bearish', quote: 'Demo quote: sell Demo Foods now.' },
  {
    key: 'motorsStill',
    person: 'dana',
    asset: 'motors',
    day: '2024-06-03',
    direction: 'bullish',
    reaffirms: 'motorsBuy',
    quote: 'Demo quote: Demo Motors is still a buy.',
  },
  { key: 'motorsSell', person: 'dana', asset: 'motors', day: '2025-03-03', direction: 'bearish', quote: 'Demo quote: time to sell Demo Motors.' },
  {
    key: 'foodsVague',
    person: 'dana',
    asset: 'foods',
    day: '2025-05-12',
    notScorable: 'vague',
    brokenLink: true,
    quote: 'Demo quote: Demo Foods could get interesting from here.',
  },
  { key: 'motorsAgain', person: 'dana', asset: 'motors', day: '2026-06-01', direction: 'bullish', quote: 'Demo quote: Demo Motors is a buy again.' },
  // Made on the last close's day, so its entry (the next trading day's close) isn't in the data yet: pending.
  { key: 'foodsPending', person: 'dana', asset: 'foods', day: '2026-11-06', direction: 'bullish', quote: 'Demo quote: Demo Foods is a buy into year end.' },
  {
    key: 'samTarget',
    person: 'sam',
    asset: 'index',
    day: '2026-03-02',
    target: { value: 6600, deadline: '2027-06-30' },
    quote: 'Demo quote: we see the Demo 500 at 6,600 by the end of June 2027.',
  },
  {
    key: 'samLate',
    person: 'sam',
    asset: 'index',
    day: '2026-10-15',
    target: { value: 6300, deadline: '2026-12-31' },
    scorerNotScorable: 'late_target',
    quote: 'Demo quote: our year-end target for the Demo 500 is 6,300.',
  },
  { key: 'rileyVague', person: 'riley', asset: 'motors', day: '2025-09-08', notScorable: 'vague', quote: 'Demo quote: Demo Motors could surprise people.' },
  {
    key: 'rileyIf',
    person: 'riley',
    asset: 'foods',
    day: '2025-10-06',
    direction: 'bullish',
    notScorable: 'conditional',
    quote: 'Demo quote: if rates fall, Demo Foods goes higher.',
  },
];

/** Morgan flips between bullish and bearish on Demo Motors every six weeks: 21 calls over 840 days, each reversal closing the last. */
const MORGAN_CALLS: DemoCall[] = Array.from({ length: 21 }, (_, i) => ({
  key: `morgan${i}`,
  person: 'morgan',
  asset: 'motors',
  day: format(addDays(parseISO('2023-12-04'), i * 42), 'yyyy-MM-dd'),
  direction: i % 2 === 0 ? 'bullish' : 'bearish',
  quote: `Demo quote: call ${i + 1} on Demo Motors.`,
}));

/** Jordan does the same on Demo Foods, starting bearish and a fortnight later, so the overall board has two ranked rows. */
const JORDAN_CALLS: DemoCall[] = Array.from({ length: 21 }, (_, i) => ({
  key: `jordan${i}`,
  person: 'jordan',
  asset: 'foods',
  day: format(addDays(parseISO('2023-12-18'), i * 42), 'yyyy-MM-dd'),
  direction: i % 2 === 0 ? 'bearish' : 'bullish',
  quote: `Demo quote: call ${i + 1} on Demo Foods.`,
}));

/** Casey's 20 claims, all past their deadline: 14 came true, 6 did not. */
const CASEY_CLAIMS: DemoCall[] = Array.from({ length: 20 }, (_, i) => {
  const day = format(addDays(parseISO('2023-11-06'), i * 30), 'yyyy-MM-dd');
  const deadline = format(addDays(parseISO(day), 200), 'yyyy-MM-dd');
  return {
    key: `casey${i}`,
    person: 'casey',
    day,
    quote: `Demo quote: we will hit milestone ${i + 1} within seven months.`,
    claim: {
      text: `Demo Motors will hit milestone ${i + 1} within seven months.`,
      test: `Demo Motors announces milestone ${i + 1} as complete by ${deadline}.`,
      topic: `milestone ${i + 1}`,
      deadline,
      resolved: i % 3 !== 2,
    },
  };
});
CALLS.push(...MORGAN_CALLS, ...JORDAN_CALLS, ...CASEY_CLAIMS);

const CORRECTION = {
  call: 'foodsSell',
  excerpt: 'Demo quote: sell Demo Foods before the next earnings report.',
  reason: 'Matched the quote to the show transcript.',
};

async function main() {
  const db = await openDemoDb();
  try {
    await seed(db);
  } finally {
    const client = db.$client as { close?: () => Promise<void>; end?: () => Promise<void> };
    await (client.close?.() ?? client.end?.());
  }
}

/** Opens the database named by DATABASE_URL after the production guards, migrated and empty. */
async function openDemoDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => !ARGS.includes(a));
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown.join(', ')}; seed-demo takes ${ARGS.join(' and ')}`);
  if (!url) throw new Error('DATABASE_URL is not set');
  if (!url.startsWith('pglite:') && !args.includes('--demo')) {
    throw new Error(
      'seed-demo writes made-up data, so it only runs on a local PGlite database (DATABASE_URL=pglite:<folder>). ' +
        'To load it into another throwaway database on purpose, add --demo.',
    );
  }
  if (args.includes('--fresh')) {
    rmSync(freshFolder(url), { recursive: true, force: true });
  }
  const db = getDb(url);
  await migrate(db);
  const [people] = await db.select({ n: count() }).from(person);
  const [assets] = await db.select({ n: count() }).from(asset);
  if (people.n > 0 || assets.n > 0) {
    throw new Error('seed-demo fills only an empty database, and this one has people or assets. Use a new folder or --fresh.');
  }
  return db;
}

async function seed(db: Db) {
  const days = weekdays(FIRST_DAY, TODAY);
  const cal = Calendar.fromDates(days);

  const assetIds = {} as Record<AssetKey, number>;
  for (const key of Object.keys(ASSETS) as AssetKey[]) {
    const [row] = await db.insert(asset).values(ASSETS[key]).returning();
    assetIds[key] = row.id;
    const ticker = ASSETS[key].ticker;
    if (ticker) await db.insert(assetTicker).values({ assetId: row.id, ticker, validFrom: FIRST_DAY });
  }
  await db.update(asset).set({ returnProxyAssetId: assetIds.spy }).where(eq(asset.id, assetIds.index));

  const series = makePrices(days);
  const priceRows = (Object.keys(series) as AssetKey[]).flatMap((key) =>
    days.map((date, i) => ({ assetId: assetIds[key], date, close: series[key][i], adjClose: series[key][i] })),
  );
  for (let i = 0; i < priceRows.length; i += 1000) await db.insert(prices).values(priceRows.slice(i, i + 1000));
  const px = (key: AssetKey, day: string) => series[key][days.indexOf(cal.lastTradingDayOnOrBefore(day)!)];

  const personIds = {} as Record<PersonKey, number>;
  for (const key of Object.keys(PEOPLE) as PersonKey[]) {
    const [row] = await db.insert(person).values(PEOPLE[key]).returning();
    personIds[key] = row.id;
  }

  // Calls, through insertCall like any importer.
  const callIds: Record<string, number> = {};
  for (const c of CALLS) {
    const madeAt = new Date(`${c.day}T17:00:00Z`); // midday in New York
    const url = `https://example.com/demo/${PEOPLE[c.person].slug}/${c.key.toLowerCase()}`;
    const src: NewSource = {
      url,
      archivedUrl: `https://web.archive.org/web/${c.day.replaceAll('-', '')}170000/${url}`,
      outlet: PEOPLE[c.person].organization,
      publishedAt: madeAt,
      excerpt: c.quote,
    };
    callIds[c.key] = await insertCall(db, {
      personId: personIds[c.person],
      assetId: c.asset && assetIds[c.asset],
      type: c.claim ? 'claim' : c.target ? 'target' : 'stance',
      direction: c.direction,
      targetValue: c.target?.value,
      deadline: c.target?.deadline ?? c.claim?.deadline,
      claimText: c.claim?.text,
      resolutionTest: c.claim?.test,
      claimTopic: c.claim?.topic,
      madeAt,
      notScorableReason: c.notScorable,
      source: src,
    });
    if (c.brokenLink) {
      const [{ sourceId }] = await db.select({ sourceId: call.sourceId }).from(call).where(eq(call.id, callIds[c.key]));
      await db.update(source).set({ linkOk: false, checkedAt: new Date(`${TODAY}T06:00:00Z`) }).where(eq(source.id, sourceId!));
    }
  }
  const fixed = CALLS.find((c) => c.key === CORRECTION.call)!;
  const [old] = await db
    .select()
    .from(source)
    .innerJoin(call, eq(call.sourceId, source.id))
    .where(eq(call.id, callIds[fixed.key]));
  await updateCall(
    db,
    callIds[fixed.key],
    {
      source: {
        url: old.source.url,
        archivedUrl: old.source.archivedUrl!,
        outlet: old.source.outlet!,
        publishedAt: old.source.publishedAt!,
        excerpt: CORRECTION.excerpt,
      },
    },
    CORRECTION.reason,
  );

  // What the scorer would write: outcomes, call statuses, portfolios and stats.
  const outcomes = new Map<string, OutcomeRow>();
  const positions = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, []])) as unknown as Record<
    PersonKey,
    (Position & { returnAssetId: number })[]
  >;
  for (const c of CALLS) {
    const callId = callIds[c.key];
    const reason = c.notScorable ?? c.scorerNotScorable;
    let row: OutcomeRow;
    if (reason) {
      row = { callId, rule: 4, verdict: 'not_scorable', notScorableReason: reason };
    } else if (c.claim) {
      row = { callId, rule: 3, verdict: c.claim.resolved ? 'right' : 'wrong' };
      await db.update(call).set({ resolution: c.claim.resolved }).where(eq(call.id, callId));
    } else if (c.reaffirms) {
      row = { ...outcomes.get(c.reaffirms)!, callId };
    } else {
      const entry = cal.firstTradingDayAfter(c.day);
      if (entry === null) {
        row = { callId, rule: 1, verdict: 'open' }; // no entry yet, so no position either
      } else if (c.target) {
        const level = px(c.asset!, entry);
        row = { callId, rule: 2, verdict: 'open', entryDate: entry, entryPrice: level, assetReturn: px(c.asset!, TODAY) / level - 1 };
        const side = c.target.value > level ? 1 : -1;
        positions[c.person].push({ callId, side, entryDate: entry, exitDate: null, exitReason: null, returnAssetId: assetIds.spy });
      } else {
        const side = c.direction === 'bearish' ? -1 : 1;
        const anniversary = format(addMonths(parseISO(entry), 12), 'yyyy-MM-dd');
        const windowEnd = anniversary <= TODAY ? cal.lastTradingDayOnOrBefore(anniversary)! : null;
        // The same person's next opposite call on the asset closes this one, if it comes before the window ends.
        const flip = CALLS.find(
          (n) =>
            n.person === c.person &&
            n.asset === c.asset &&
            n.day > c.day &&
            (n.direction === 'bullish' || n.direction === 'bearish') &&
            n.direction !== c.direction &&
            !n.notScorable &&
            !n.scorerNotScorable,
        );
        const reversal = flip ? cal.firstTradingDayAfter(flip.day) : null;
        const byReversal = reversal !== null && (windowEnd === null || reversal < windowEnd);
        const exit = byReversal ? reversal : windowEnd;
        row = stanceOutcome(callId, c.asset!, side, entry, exit, px);
        const exitReason = exit === null ? null : byReversal ? 'reversal' : 'window';
        positions[c.person].push({ callId, side, entryDate: entry, exitDate: exit, exitReason, returnAssetId: assetIds[c.asset!] });
      }
    }
    outcomes.set(c.key, row);
    const reaffirmed = c.reaffirms ? { tradeRole: 'reaffirms' as const, reaffirmsCallId: callIds[c.reaffirms] } : {};
    await db.update(call).set({ status: row.verdict, ...reaffirmed }).where(eq(call.id, callId));
  }
  await db.insert(outcome).values([...outcomes.values()]);

  const lookup = priceLookup(series, assetIds, days);
  for (const key of Object.keys(PEOPLE) as PersonKey[]) {
    const portfolio = buildPortfolio(positions[key], lookup, assetIds.spy, cal, TODAY);
    const rows = (portfolio?.days ?? []).map((d) => ({ personId: personIds[key], ...d }));
    for (let i = 0; i < rows.length; i += 1000) await db.insert(portfolioDaily).values(rows.slice(i, i + 1000));
    const mine = CALLS.filter((c) => c.person === key);
    await db.insert(personStats).values(stats(personIds[key], key, mine, outcomes, portfolio));
  }

  await seedReviewQueue(db, assetIds.motors);
  await seedAdminWork(db);

  console.log(
    `Demo data loaded (made up, for dev and tests only): ${CALLS.length} calls by ${Object.keys(PEOPLE).length} demo ` +
      `people. Open /people/${PEOPLE.dana.slug}, /people/${PEOPLE.morgan.slug} or /leaderboards/overall.`,
  );
}

/** Rule 1 on a stock: the call's return against SPY over its window (to TODAY while open), plus 1- and 3-month context. */
function stanceOutcome(
  callId: number,
  key: AssetKey,
  side: 1 | -1,
  entry: string,
  exit: string | null,
  px: (key: AssetKey, day: string) => number,
): OutcomeRow {
  const end = exit ?? TODAY;
  const ret = (k: AssetKey, to: string) => px(k, to) / px(k, entry) - 1;
  const assetReturn = ret(key, end);
  const benchmarkReturn = ret('spy', end);
  const excessReturn = assetReturn - benchmarkReturn;
  /** The return `months` after entry, for the asset or SPY; null until that day has passed. */
  const after = (k: AssetKey, months: number) => {
    const day = format(addMonths(parseISO(entry), months), 'yyyy-MM-dd');
    return day <= TODAY ? ret(k, day) : null;
  };
  return {
    callId,
    rule: 1,
    verdict: exit === null ? 'open' : side * excessReturn > 0 ? 'right' : 'wrong',
    entryDate: entry,
    entryPrice: px(key, entry),
    exitDate: exit,
    exitPrice: exit === null ? null : px(key, exit),
    assetReturn,
    benchmarkReturn,
    excessReturn,
    ret1m: after(key, 1),
    ret3m: after(key, 3),
    benchmark1m: after('spy', 1),
    benchmark3m: after('spy', 3),
  };
}

/** person_stats as the scorer computes them: reaffirms don't count separately (ruling R7b). */
function stats(
  personId: number,
  key: PersonKey,
  mine: DemoCall[],
  outcomes: Map<string, OutcomeRow>,
  portfolio: PortfolioResult | null,
): typeof personStats.$inferInsert {
  const counted = mine.filter((c) => !c.reaffirms && outcomes.get(c.key)!.verdict !== 'not_scorable');
  const closed = counted.filter((c) => ['right', 'wrong'].includes(outcomes.get(c.key)!.verdict));
  const right = closed.filter((c) => outcomes.get(c.key)!.verdict === 'right').length;
  const made = counted.map((c) => Date.parse(c.day)).sort((a, b) => a - b);
  const claims = closed.filter((c) => c.claim);
  const claimsRight = claims.filter((c) => c.claim!.resolved).length;
  const spanDays = made.length > 1 ? Math.round((made[made.length - 1] - made[0]) / 86_400_000) : 0;
  const group = PEOPLE[key].group;
  return {
    personId,
    group,
    cagr: portfolio?.cagr ?? null,
    benchmarkCagr: portfolio?.benchmarkCagr ?? null,
    gap: portfolio?.gap ?? null,
    inverseGap: portfolio?.inverseGap ?? null,
    hitRate: closed.length > 0 ? right / closed.length : null,
    closedScored: closed.length,
    scorableCalls: counted.length,
    allCalls: mine.length,
    scorableShare: mine.length > 0 ? counted.length / mine.length : null,
    resolvedClaims: claims.length,
    claimWilson: wilsonLowerBound(claimsRight, claims.length),
    spanDays,
    // The leaderboard minimums (spec 4.5): Dana, Sam and Riley have a handful of calls, far under 20.
    eligible: group === 'ceo' ? claims.length >= 20 : counted.length >= 20 && spanDays >= 730,
  };
}

/** Monday-to-Friday dates from `from` to `to`: the demo's trading days. */
function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Closes per asset on each of `days`, rounded to cents. */
function makePrices(days: string[]): Record<AssetKey, number[]> {
  const path = (key: Exclude<AssetKey, 'index'>) =>
    days.map((day, i) => {
      const wiggle = 1 + 0.012 * Math.sin(i / 4.1 + WIGGLE_PHASE[key]) + 0.006 * Math.sin(i / 1.7 + 2 * WIGGLE_PHASE[key]);
      return Math.round(along(PATHS[key], day) * wiggle * 100) / 100;
    });
  const spy = path('spy');
  return { spy, motors: path('motors'), foods: path('foods'), index: spy.map((p) => Math.round(p * INDEX_PER_SPY * 100) / 100) };
}

/** The price on `day` on a path of points, joined by constant growth between them. */
function along(points: [string, number][], day: string): number {
  if (day <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [d1, p1] = points[i];
    if (day > d1) continue;
    const [d0, p0] = points[i - 1];
    const t = (Date.parse(day) - Date.parse(d0)) / (Date.parse(d1) - Date.parse(d0));
    return p0 * (p1 / p0) ** t;
  }
  return points[points.length - 1][1];
}

/** The PriceLookup buildPortfolio reads: the close on or before a date (close and adj_close are equal here). */
function priceLookup(series: Record<AssetKey, number[]>, ids: Record<AssetKey, number>, days: string[]): PriceLookup {
  const byId = new Map((Object.keys(ids) as AssetKey[]).map((k) => [ids[k], series[k]]));
  const lookup = (assetId: number, date: string) => {
    const list = byId.get(assetId);
    let i = days.length - 1;
    while (i >= 0 && days[i] > date) i--;
    return list && i >= 0 ? { date: days[i], value: list[i] } : null;
  };
  return Object.assign(lookup, { flush: async () => {} });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

/** The demo review queue: a job with sampled drafts to approve, fix and reject, plus drafts that belong to no job. */
async function seedReviewQueue(db: Db, motorsId: number) {
  const [quinn] = await db
    .insert(person)
    .values({ slug: 'quinn-demo', name: 'Quinn Demo', group: 'congress', role: 'Demo member of Congress' })
    .returning();
  const [demoJob] = await db.insert(job).values({ feed: 'tv', year: 2026, status: 'awaiting_review', costSoFar: 120, costCap: 400 }).returning();
  const when = (day: string) => new Date(`${day}T17:00:00Z`);
  const quote = (name: string, day: string) => ({
    sourceUrl: `https://example.com/demo/review/${name}`,
    source: {
      archivedUrl: `https://web.archive.org/web/${day.replaceAll('-', '')}170000/https://example.com/demo/review/${name}`,
      outlet: 'Demo Network',
      publishedAt: when(day),
      excerpt: `Demo quote: review ${name}.`,
    },
  });
  const base = { feed: 'congress', kind: 'call', confidence: 'low', personId: quinn.id, assetId: motorsId, type: 'stance', jobId: demoJob.id } as const;
  const ids: number[] = [];
  for (const [name, day, direction] of [
    ['approve-me', '2026-10-05', 'bullish'],
    ['reject-me', '2026-10-06', 'bearish'],
    ['fix-me', '2026-10-07', 'bullish'],
    ['leave-me', '2026-10-08', 'bullish'],
  ] as const) {
    ids.push(await insertDraft(db, { ...base, ...quote(name, day), direction, madeAt: when(day) }));
  }
  await db.update(draft).set({ status: 'sampled', sampled: true, fetchedTextSnippet: 'Demo fetched text: the host says Demo Motors is the one to own.' }).where(eq(draft.jobId, demoJob.id));
  // A second job whose single sampled draft, once judged right, publishes the two drafts that were not sampled.
  const [robin] = await db
    .insert(person)
    .values({ slug: 'robin-demo', name: 'Robin Demo', group: 'congress', role: 'Demo member of Congress' })
    .returning();
  const [cleanJob] = await db.insert(job).values({ feed: 'strategist', year: 2025, status: 'awaiting_review', costSoFar: 90, costCap: 400 }).returning();
  const clean = { ...base, personId: robin.id, jobId: cleanJob.id, feed: 'strategist' } as const;
  const cleanIds: number[] = [];
  for (const [name, day, confidence] of [
    ['clean-sampled', '2026-09-01', 'low'],
    ['clean-rest-one', '2026-09-08', 'high'],
    ['clean-rest-two', '2026-09-15', 'medium'],
  ] as const) {
    cleanIds.push(await insertDraft(db, { ...clean, ...quote(name, day), confidence, direction: 'bullish', madeAt: when(day) }));
  }
  await db.update(draft).set({ status: 'sampled', sampled: true }).where(eq(draft.id, cleanIds[0]));
  // A paused job that set aside two people whose page search kept failing (it has no drafts, so nothing is waiting).
  await db.insert(job).values({
    feed: 'ceo',
    year: 2024,
    status: 'capped',
    skipped: [
      { key: 'demo-ceo-one|2024-01-01|2024-12-31', note: 'Discovery failed: gdelt_tv: GDELT answered 429', day: '2026-11-20' },
      { key: 'demo-ceo-two|2024-01-01|2024-12-31', note: 'Discovery failed: gdelt_tv: GDELT answered 429', day: '2026-11-21' },
    ],
  });
  // Drafts the Congress importer set aside belong to no job; filings only the scan reader can read are not reviewable.
  await insertDraft(db, { ...base, ...quote('importer-draft', '2026-10-09'), jobId: undefined, direction: 'bullish', madeAt: when('2026-10-09'), reason: 'unresolved_asset' });
  await insertDraft(db, { feed: 'congress', kind: 'unparsed_filing', confidence: 'low', reason: 'scanned_filing', sourceUrl: 'https://example.com/demo/review/scan' });
}

/**
 * What the claims and flags pages show: Avery Demo's claims and flags. Nothing here touches the scorer's tables, so the
 * boards and the other demo people's pages stay as they were. The two past-due claims go in newest deadline first, to
 * show that the list sorts by deadline.
 */
async function seedAdminWork(db: Db) {
  const [avery] = await db
    .insert(person)
    .values({ slug: 'avery-demo', name: 'Avery Demo', group: 'ceo', role: 'Demo chief executive', organization: 'Demo Foods' })
    .returning();
  const claims = [
    ['past-late', '2025-04-01', '2025-09-30', 'Demo Foods will open its second plant by the end of September 2025.', 'Demo Foods announces the second plant is open on or before 2025-09-30.'],
    ['past-early', '2025-01-15', '2025-06-30', 'Demo Foods will cut its debt in half by the end of June 2025.', 'Demo Foods reports total debt at or below half of the January 2025 figure in a filing dated on or before 2025-06-30.'],
    ['future', '2026-10-01', '2035-12-31', 'Demo Foods will be in every state by the end of 2035.', 'Demo Foods lists a store in all fifty states by 2035-12-31.'],
    ['flag-dismiss', '2026-09-01', '2035-06-30', 'Demo Foods will double its menu by the middle of 2035.', 'Demo Foods lists at least twice the menu items of today by 2035-06-30.'],
    ['flag-uphold', '2026-09-02', '2035-09-30', 'Demo Foods will pay its first dividend by the end of September 2035.', 'Demo Foods announces a dividend payment on or before 2035-09-30.'],
    ['flag-decided', '2026-09-03', '2035-03-31', 'Demo Foods will hire 500 people by the end of March 2035.', 'Demo Foods reports 500 more employees than today by 2035-03-31.'],
  ] as const;
  const ids: Record<string, number> = {};
  for (const [key, day, deadline, claimText, resolutionTest] of claims) {
    const madeAt = new Date(`${day}T17:00:00Z`);
    const url = `https://example.com/demo/avery-demo/${key}`;
    ids[key] = await insertCall(db, {
      personId: avery.id,
      type: 'claim',
      deadline,
      claimText,
      resolutionTest,
      claimTopic: key,
      madeAt,
      source: {
        url,
        archivedUrl: `https://web.archive.org/web/${day.replaceAll('-', '')}170000/${url}`,
        outlet: 'Demo Foods',
        publishedAt: madeAt,
        excerpt: `Demo quote: ${claimText}`,
      },
    });
  }
  await db.insert(flag).values([
    { callId: ids['flag-dismiss'], email: 'reader@example.com', reason: 'The quote is from a different company.' },
    { callId: ids['flag-uphold'], email: null, reason: 'The deadline in the quote is later than the one shown.' },
    {
      callId: ids['flag-decided'],
      email: 'old-reader@example.com',
      reason: 'Already checked.',
      status: 'dismissed',
      decidedAt: new Date('2026-10-20T12:00:00Z'),
      decisionNote: 'The call is right.',
    },
  ]);
}
