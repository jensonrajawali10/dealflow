import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { GROUPS } from '@/core/types';
import { siteDb } from '@/site/db';
import { boardText, safeHref } from '@/site/display';
import { coverageGaps, getCoverageOrNull, yearRanges } from '@/site/queries';
import styles from '@/site/site.module.css';

export const metadata: Metadata = {
  title: 'How the scores work',
  description: 'The four rules, the follow-the-calls portfolio, who appears on a leaderboard, and a worked example.',
};

const HOUSE = 'https://disclosures-clerk.house.gov/FinancialDisclosure';
const SENATE = 'https://efdsearch.senate.gov/search/';

/** The scoring rules in plain English. Only the "What is covered so far" section reads data, on every request. */
export default async function Methodology() {
  await connection();
  const coverage = await getCoverageOrNull(siteDb); // null on a database fault: the section is left out
  const house = safeHref(HOUSE);
  const senate = safeHref(SENATE);
  return (
    <main className={`${styles.page} ${styles.prose}`}>
      <h1 className={styles.title}>How the scores work</h1>
      <p>
        Every call on this site is a public statement with an exact quote and an archived copy of where it was said. Each
        one is judged under one of four fixed rules, and the verdict reads “Right” or “Wrong under rule N”. The verdict
        is about the call, never about the person.
      </p>
      <p>
        Returns use prices adjusted for splits and dividends, so they are total returns. The benchmark is the S&amp;P 500
        total return, measured with an S&amp;P 500 index fund (SPY). Call dates are read in New York time.
      </p>

      <h2>Entry and exit</h2>
      <p>
        A call is measured from the close of the first full trading day after it was made, because that is the price
        someone acting on it could actually have got. The one exception is a member of Congress’s trade, which is
        measured from the close on the trade date.
      </p>

      <h2 id="rule-1">Rule 1: stance calls and trades</h2>
      <p>This covers TV pundits’ buy and sell calls and members of Congress’s trades.</p>
      <ul>
        <li>
          For a stock or ETF, a bullish call (a buy) is right if the stock beat the S&amp;P 500 over the window. A bearish
          call (a sell) is right if it trailed the S&amp;P 500.
        </li>
        <li>
          For anything else (an index, a commodity, a crypto asset or a rate), a bullish call is right if the asset
          went up over the window and a bearish call is right if it went down. A call on SPY or another S&amp;P 500 index
          fund (VOO, IVV, SPLG or SPYM) cannot beat the S&amp;P 500, because it is the S&amp;P 500, so it is judged on its
          own direction, like an index.
        </li>
        <li>
          The window runs from entry until the person reverses on the same asset, or 12 months, whichever comes first.
          A reversal closes the old call and opens a new one.
        </li>
        <li>
          Saying “still a buy” again adds to the thread but does not restart the window. A repeat shows the earlier
          call’s verdict and is never counted twice.
        </li>
        <li>“Hold” after an existing stance keeps that stance. A hold with no earlier stance is not scorable.</li>
        <li>
          Open calls show their return so far. They count in the portfolio below, but not in the hit rate until they
          close.
        </li>
        <li>
          For Congress, a purchase is bullish and a sale is bearish. Any sale of a stock with an open purchase closes it,
          including a partial sale, because amounts are only disclosed as ranges. Every trade counts equally, whatever
          its disclosed range.
        </li>
      </ul>

      <h2 id="rule-2">Rule 2: price targets</h2>
      <p>This covers strategists’ targets for an index, a commodity, a crypto asset or a rate.</p>
      <ul>
        <li>
          Only the first target a person sets for a given deadline counts. Later revisions stay in the thread but are not
          scored.
        </li>
        <li>A target set less than 90 days before its deadline is not scorable, so late calls cannot earn easy credit.</li>
        <li>
          The target is right if its direction was right: the level at the deadline moved the same way from the level
          when the target was made as the target itself did.
        </li>
        <li>
          The miss is how far the actual level ended from the target, as a share of the actual level. It is shown on
          every target and averaged on the person’s page, but it does not change right or wrong.
        </li>
        <li>
          One exception applies to a price target on a single stock or ETF: if the stock splits between the day the
          target was made and its deadline, the target is not scorable (“split target”), because the target and the
          price are no longer in the same units.
        </li>
      </ul>

      <h2 id="rule-3">Rule 3: yes or no claims with a deadline</h2>
      <p>This covers CEOs’ claims, such as “robotaxis by 2020”.</p>
      <ul>
        <li>A reviewer writes a one-sentence resolution test for each claim: what must be true by the deadline.</li>
        <li>After the deadline the reviewer marks the claim true or false. There is no partial credit.</li>
        <li>
          If the person moves the deadline, the original claim is marked false and the new deadline becomes a new claim.
          Person pages show how many deadlines moved.
        </li>
      </ul>

      <h2 id="rule-4">Rule 4: not scorable</h2>
      <p>
        Vague statements, conditional ones (“8,000 if the Fed cuts”) and untestable ones are kept and shown in their
        thread, labeled not scorable with the reason. They do not count toward any stat.
      </p>

      <h2 id="portfolio">The headline score: following the calls</h2>
      <p>
        The headline number is the yearly growth rate (CAGR) you would have earned by following a person’s calls, next
        to the S&amp;P 500’s over the same dates. The gap between them, in percentage points a year, is what the
        leaderboards rank by.
      </p>
      <ul>
        <li>
          Start with $10,000. Every scorable call becomes a position for exactly its scoring window: long if it is
          bullish, short if it is bearish. A price target above the level when it was made counts as bullish and one
          below counts as bearish.
        </li>
        <li>Open positions share the portfolio equally and are rebalanced every day.</li>
        <li>On days with no open position, the portfolio holds the S&amp;P 500.</li>
        <li>
          Open calls count from their entry date, so the number is current to the latest close. A rate such as the
          10-year yield is judged on direction but left out of the portfolio, because a yield cannot be bought.
        </li>
        <li>
          The portfolio assumes no trading costs, no taxes and no fees for borrowing shares to short. Real results would
          be lower.
        </li>
        <li>
          The CAGR is the ending value divided by the starting value, raised to the power of one over the number of years
          (days divided by 365.25), minus one.
        </li>
        <li>
          The yearly growth rate and the gap are shown only after a year of calls. Before that, a person’s page shows the
          total return so far, because a yearly rate worked out from a few months can be wildly misleading.
        </li>
      </ul>

      <h2 id="leaderboards">Who appears on a leaderboard</h2>
      <ul>
        <li>
          TV pundits, strategists and members of Congress appear after at least 20 closed calls spanning at least 2
          years, so a few lucky calls cannot top a board. A closed call is one with a verdict of Right or Wrong; open
          and not scorable calls do not count. They are ranked by the gap above. The overall board combines
          these three groups.
        </li>
        <li>
          CEOs appear after at least 20 resolved claims. They are ranked by the lower bound of the 95% Wilson score
          interval on their hit rate, which rewards a good record over many claims more than a perfect record over few.
        </li>
        <li>
          A person who has not reached the minimums still has a page, with every call, its quote and its verdict.
        </li>
      </ul>

      <h2 id="example">Worked example: Stock X</h2>
      <div className={styles.example}>
        <p>
          On Monday, January 6, a pundit says Stock X is a buy. That is a bullish call, so the entry is Tuesday’s close:
          $50.00.
        </p>
        <p>
          Twelve months later Stock X closes at $60.00, a gain of 20%. Over the same dates the S&amp;P 500 returned 12%.
          Stock X beat it by 8 points, so the call is “Right” under rule 1. Had the pundit called it a sell, the same
          numbers would read “Wrong under rule 1”.
        </p>
        <p>
          For the portfolio, suppose this is the pundit’s only call open that year. The $10,000 sits in Stock X for the
          window and in the S&amp;P 500 the rest of the time. If a second call, a sell on Stock Y, were open at the same
          time, half the portfolio would be long Stock X and half short Stock Y.
        </p>
        <p>
          Say following the pundit’s calls turned $10,000 into $14,400 over two years while the S&amp;P 500 turned
          $10,000 into $12,100 over the same two dates. The yearly rate is 20.0% (the square root of 1.44, minus one)
          against 10.0% for the S&amp;P 500, a gap of 10.0 points a year.
        </p>
        <p>
          A price target works the same way on direction. If a strategist sets a target of 6,600 for an index that stands
          at 6,000, it is a bullish target. If the index is at 6,200 at the deadline it was right, because the level rose.
          The miss is 400 divided by 6,200, or 6.5%, and it does not change the verdict.
        </p>
      </div>

      <h2 id="sources">Where the data comes from</h2>
      <p>
        Congress data comes from the official House and Senate disclosures
        {house && senate && (
          <>
            {' '}
            (<a href={house} rel="noreferrer">House</a>, <a href={senate} rel="noreferrer">Senate</a>)
          </>
        )}
        . Other calls come from public statements, each with a source link and an archived copy. If the original link
        stops working, the page falls back to the archived copy. Television captions and news search: the{' '}
        <a href="https://www.gdeltproject.org/" rel="noreferrer">GDELT Project</a> (https://www.gdeltproject.org/), from
        the Internet Archive’s TV News Archive.
      </p>

      {coverage && (
        <>
          <h2 id="coverage">What is covered so far</h2>
          <p>The scorecard is built year by year, so some years are still being collected. Here are the years with calls so far.</p>
          <ul>
            {GROUPS.map((group) => {
              const years = coverage[group];
              if (years.length === 0) {
                return (
                  <li key={group}>
                    {boardText(group)}: not collected yet.
                  </li>
                );
              }
              const first = years[0];
              const last = years[years.length - 1];
              const missing = coverageGaps(years, first, last);
              return (
                <li key={group}>
                  {boardText(group)}: {first === last ? first : `${first} to ${last}`}
                  {missing.length > 0 ? `, with no calls yet in ${yearRanges(missing)}` : ''}.
                </li>
              );
            })}
          </ul>
        </>
      )}

      <h2 id="corrections">Corrections</h2>
      <p>
        Anyone can flag a call, including the person it scores. The call shows “Under review” until a reviewer decides,
        and every edit to a published call is listed in its public change log.
      </p>
      <p>
        <Link href="/leaderboards/overall">See the leaderboards</Link>
      </p>
    </main>
  );
}
