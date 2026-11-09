import { readFileSync } from 'node:fs';
import { TZDate } from '@date-fns/tz';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import { ASSET_TYPES, CALL_STATUSES, CALL_TYPES, DIRECTIONS, NOT_SCORABLE_REASONS } from '../../src/core/types';
import { buildThreads, type CallInput } from '../../src/scoring/threads';
import { type Outcome, scoreCall } from '../../src/scoring/verdicts';
import { weekdayCalendar } from '../helpers/calendar';
import { priceLookup } from '../helpers/prices';

// Schema of tests/fixtures/scoring-cases.yaml (its header explains the format).
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const measure = z.number().optional();

const Asset = z
  .object({
    name: z.string().optional(),
    type: z.enum(ASSET_TYPES),
    proxy: z.number().optional(),
    last_price_date: day.optional(),
    prices: z.record(day, z.union([z.number(), z.tuple([z.number(), z.number()])])).default({}),
  })
  .strict();

const Call = z
  .object({
    id: z.number(),
    person: z.number().default(1),
    asset: z.number().optional(),
    type: z.enum(CALL_TYPES),
    direction: z.enum(DIRECTIONS).optional(),
    made_at: z.iso.datetime({ offset: true }).optional(),
    trade_date: day.optional(),
    target: z.number().optional(),
    deadline: day.optional(),
    resolution: z.boolean().nullable().optional(),
    not_scorable: z.enum(NOT_SCORABLE_REASONS).optional(),
  })
  .strict();

const Expected = z
  .object({
    call: z.number(),
    rule: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    verdict: z.enum(CALL_STATUSES),
    not_scorable_reason: z.enum(NOT_SCORABLE_REASONS).optional(),
    entry_date: day.optional(),
    entry_price: measure,
    exit_date: day.optional(),
    exit_price: measure,
    asset_return: measure,
    benchmark_return: measure,
    excess_return: measure,
    miss_pct: measure,
    ret_1m: measure,
    ret_3m: measure,
    benchmark_1m: measure,
    benchmark_3m: measure,
  })
  .strict();

const Fixture = z.object({
  today: day,
  spy: z.number(),
  calendar: z.object({ from: day, to: day, holidays: z.array(day) }),
  cases: z.array(
    z
      .object({
        name: z.string(),
        note: z.string().optional(),
        checked_by: z.string(),
        assets: z.record(z.string(), Asset).default({}),
        calls: z.array(Call),
        expected: z.array(Expected),
      })
      .strict(),
  ),
});

type FixtureCall = z.infer<typeof Call>;
type FixtureAsset = z.infer<typeof Asset>;
type Field = Exclude<keyof z.infer<typeof Expected>, 'call'>;

const fixture = Fixture.parse(parse(readFileSync(new URL('../fixtures/scoring-cases.yaml', import.meta.url), 'utf8')));
const cal = weekdayCalendar(fixture.calendar.from, fixture.calendar.to, fixture.calendar.holidays);

/** A Congress trade is made at 12:00 New York time on its trade date (ruling R2-4); other calls give made_at. */
function madeAt(c: FixtureCall): Date {
  if (c.type === 'trade' && c.trade_date) {
    const [y, m, d] = c.trade_date.split('-').map(Number);
    return new Date(new TZDate(y, m - 1, d, 12, 'America/New_York').getTime());
  }
  if (c.type !== 'trade' && c.made_at) return new Date(c.made_at);
  throw new Error(`call ${c.id}: a trade needs trade_date and any other call needs made_at`);
}

function toCallInput(c: FixtureCall, assets: Record<string, FixtureAsset>): CallInput {
  const asset = c.asset === undefined ? undefined : assets[c.asset];
  if (c.asset !== undefined && !asset) throw new Error(`call ${c.id}: asset ${c.asset} is not listed in the case`);
  return {
    id: c.id,
    personId: c.person,
    assetId: c.asset ?? null,
    assetType: asset?.type ?? null,
    type: c.type,
    direction: c.direction ?? null,
    madeAt: madeAt(c),
    tradeDate: c.trade_date,
    targetValue: c.target,
    deadline: c.deadline,
    resolution: c.resolution === true ? 'true' : c.resolution === false ? 'false' : null,
    notScorableReason: c.not_scorable,
    lastPriceDate: asset?.last_price_date ?? null,
    returnProxyAssetId: asset?.proxy ?? null,
  };
}

const FIELDS: Field[] = [
  'rule', 'verdict', 'not_scorable_reason', 'entry_date', 'entry_price', 'exit_date', 'exit_price',
  'asset_return', 'benchmark_return', 'excess_return', 'miss_pct', 'ret_1m', 'ret_3m', 'benchmark_1m', 'benchmark_3m',
];
const camel = (field: Field) => field.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()) as keyof Outcome;
const round6 = (v: unknown) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 + 0 : (v ?? null));

/** Every field, null when absent and numbers to 6 decimal places, so both sides compare as written. */
const asWritten = (get: (field: Field) => unknown) => Object.fromEntries(FIELDS.map((f) => [f, round6(get(f))]));

describe('scoring fixture', () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const prices = priceLookup(Object.fromEntries(Object.entries(c.assets).map(([id, a]) => [id, a.prices])));
      const calls = c.calls.map((call) => toCallInput(call, c.assets));
      const expected = new Map(c.expected.map((e) => [e.call, e]));
      expect([...expected.keys()].sort((a, b) => a - b)).toEqual(calls.map((call) => call.id).sort((a, b) => a - b));

      const { positions, annotations } = buildThreads(calls, cal, fixture.today);
      const positionOf = new Map(positions.map((p) => [p.callId, p]));
      for (const call of calls) {
        // A reaffirm is scored on the position of the call it reaffirms.
        const pos = positionOf.get(annotations.get(call.id)?.reaffirmsCallId ?? call.id) ?? null;
        const outcome = scoreCall(call, pos, annotations, prices, fixture.spy, cal, fixture.today);
        const want = expected.get(call.id);
        expect(asWritten((f) => outcome[camel(f)]), `call ${call.id}`).toEqual(asWritten((f) => want?.[f]));
      }
    });
  }
});
