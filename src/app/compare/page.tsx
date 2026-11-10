import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { siteDb } from '@/site/db';
import {
  formatMoney,
  formatPercent,
  formatPoints,
  groupText,
  hitRateText,
  initials,
  PORTFOLIO_START,
  type HeadlineStats,
} from '@/site/display';
import { getCompare, listPeople, type CompareSide, type PersonLink } from '@/site/queries';
import styles from '@/site/site.module.css';

export const metadata: Metadata = { title: 'Compare two people' };

const NOT_ENOUGH = 'Not enough scored calls yet';
const NEEDS_YEAR = 'Needs a year of calls';

/** A query value as one string: the first when it is repeated, empty when missing. */
const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? '';

/** Two people side by side on the person page's stats. Missing or unknown people give a message and the picker. */
export default async function Compare({ searchParams }: PageProps<'/compare'>) {
  await connection();
  const query = await searchParams;
  const slugA = one(query.a);
  const slugB = one(query.b);
  const db = siteDb();
  const people = await listPeople(db);
  const { a, b } = slugA && slugB ? await getCompare(db, slugA, slugB) : { a: null, b: null };

  const problem = problemWith({ slugA, slugB, a, b });

  return (
    <main className={styles.page}>
      <h1 className={styles.title}>Compare two people</h1>
      <p className={`${styles.muted} ${styles.lede}`}>
        Pick two people to see their growth rate, gap, hit rate and call counts side by side.
      </p>

      <form method="get" action="/compare" className={styles.picker}>
        <Picker name="a" label="First person" people={people} selected={a?.person.slug} />
        <Picker name="b" label="Second person" people={people} selected={b?.person.slug} />
        <button type="submit" className={styles.button}>
          Compare
        </button>
      </form>

      {problem && (
        <p role="alert" className={styles.alert}>
          {problem}
        </p>
      )}
      {a && b && !problem && <Table a={a} b={b} />}
    </main>
  );
}

function problemWith({ slugA, slugB, a, b }: { slugA: string; slugB: string; a: CompareSide | null; b: CompareSide | null }) {
  if (!slugA && !slugB) return null;
  if (!slugA || !slugB) return `Pick a ${slugA ? 'second' : 'first'} person to compare with.`;
  if (!a) return 'The first person was not found. Pick someone from the list.';
  if (!b) return 'The second person was not found. Pick someone from the list.';
  if (a.person.id === b.person.id) return 'Pick two different people to compare.';
  return null;
}

function Picker({ name, label, people, selected }: { name: string; label: string; people: PersonLink[]; selected?: string }) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={selected ?? ''} required>
        <option value="" disabled>
          Choose a person
        </option>
        {people.map((p) => (
          <option key={p.id} value={p.slug}>
            {p.name} ({groupText(p.group)})
          </option>
        ))}
      </select>
    </label>
  );
}

type Row = { label: string; cells: [string, string] };

/** The stats, one row each; a yearly rate or gap shows only for a portfolio spanning a year (ruling R7a). */
function rows(a: CompareSide, b: CompareSide): Row[] {
  const both = [a, b] as const;
  const pair = (cell: (s: CompareSide) => string): [string, string] => [cell(a), cell(b)];
  const yearly = (s: CompareSide, pick: (h: Extract<HeadlineStats, { kind: 'cagr' }>) => string) => {
    const h = s.headline;
    if (h.kind === 'cagr') return pick(h);
    return h.kind === 'none' ? NOT_ENOUGH : h.kind === 'total' ? NEEDS_YEAR : 'Not available';
  };
  const out: Row[] = [
    { label: 'Group', cells: pair((s) => groupText(s.person.group)) },
    { label: 'Yearly growth rate', cells: pair((s) => yearly(s, (h) => formatPercent(h.cagr))) },
    { label: 'S&P 500 yearly rate, same dates', cells: pair((s) => yearly(s, (h) => formatPercent(h.benchmarkCagr))) },
    { label: 'Gap', cells: pair((s) => yearly(s, (h) => `${formatPoints(h.gap)} a year`)) },
  ];
  if (both.some((s) => s.headline.kind === 'total')) {
    const total = (s: CompareSide) =>
      s.headline.kind === 'total'
        ? `${formatPercent(s.headline.total)} against ${formatPercent(s.headline.benchmarkTotal)} for the S&P 500 (from ${formatMoney(PORTFOLIO_START)})`
        : 'Not applicable';
    out.push({ label: 'Return so far, under a year of calls', cells: pair(total) });
  }
  const stat = (s: CompareSide, pick: (stats: NonNullable<CompareSide['stats']>) => string) =>
    s.stats && s.stats.scorableCalls > 0 ? pick(s.stats) : NOT_ENOUGH;
  out.push(
    { label: 'Hit rate', cells: pair((s) => stat(s, (x) => hitRateText(x))) },
    { label: 'Scored calls', cells: pair((s) => (s.stats ? String(s.stats.scorableCalls) : '0')) },
    { label: 'Closed calls', cells: pair((s) => (s.stats ? String(s.stats.closedScored) : '0')) },
    { label: 'All calls', cells: pair((s) => (s.stats ? String(s.stats.allCalls) : '0')) },
  );
  return out;
}

function Table({ a, b }: { a: CompareSide; b: CompareSide }) {
  return (
    <table className={styles.compareTable}>
      <caption className={styles.srOnly}>
        {a.person.name} and {b.person.name} compared
      </caption>
      <thead>
        <tr>
          <td />
          {[a, b].map((s) => (
            <th key={s.person.id} scope="col">
              <span aria-hidden="true">{initials(s.person.name)} </span>
              <Link href={`/people/${s.person.slug}`}>{s.person.name}</Link>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows(a, b).map((row) => (
          <tr key={row.label}>
            <th scope="row">{row.label}</th>
            <td>{row.cells[0]}</td>
            <td>{row.cells[1]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
