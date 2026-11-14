import { expect, it } from 'vitest';
import { insertDraft, type NewDraft } from '../../src/core/drafts';
import { asset, call, draft, person, source } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

const FILING = 'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2024/20025207.pdf';
const ARCHIVED = `https://web.archive.org/web/20240606120000/${FILING}`;

async function setup() {
  const db = await createTestDb();
  const [member] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample member', group: 'congress' }).returning();
  const [msft] = await db.insert(asset).values({ ticker: 'MSFT', name: 'Microsoft Corporation', type: 'stock' }).returning();
  return { db, member, msft };
}

/** A filing row that needs a person's eyes: its trade date is after its filing date. */
const tradeDraft = (personId: number, assetId: number, over: Partial<NewDraft> = {}): NewDraft => ({
  feed: 'congress',
  kind: 'call',
  reason: 'bad_date',
  sourceUrl: FILING,
  confidence: 'low',
  personId,
  assetId,
  type: 'trade',
  direction: 'bullish',
  madeAt: new Date('2024-07-01T16:00:00Z'),
  tradeDate: '2024-07-01',
  owner: 'spouse',
  amountRange: '$1,001 - $15,000',
  externalId: 'house:20025207:3',
  agentNotes: 'The row is dated after the filing.',
  source: {
    url: FILING,
    archivedUrl: ARCHIVED,
    outlet: 'U.S. House of Representatives, Office of the Clerk',
    publishedAt: new Date('2024-06-05T16:00:00Z'),
    excerpt: 'SP Microsoft Corporation - Common Stock (MSFT) [ST] P 07/01/2024 06/05/2024 $1,001 - $15,000',
  },
  ...over,
});

it('stores a trade draft with its source and what the row said, and no call', async () => {
  const { db, member, msft } = await setup();
  const id = await insertDraft(db, tradeDraft(member.id, msft.id));

  const [saved] = await db.select().from(source);
  expect(saved).toMatchObject({
    url: FILING,
    archivedUrl: ARCHIVED,
    outlet: 'U.S. House of Representatives, Office of the Clerk',
    publishedAt: new Date('2024-06-05T16:00:00Z'),
    excerpt: 'SP Microsoft Corporation - Common Stock (MSFT) [ST] P 07/01/2024 06/05/2024 $1,001 - $15,000',
  });
  expect(await db.select().from(draft)).toEqual([
    {
      id,
      jobId: null,
      personId: member.id,
      assetId: msft.id,
      madeAt: new Date('2024-07-01T16:00:00Z'),
      type: 'trade',
      direction: 'bullish',
      targetValue: null,
      deadline: null,
      claimText: null,
      resolutionTest: null,
      deadlineMoved: false,
      sourceId: saved.id,
      previousCallId: null,
      confidence: 'low',
      agentNotes: 'The row is dated after the filing.',
      kind: 'call',
      reason: 'bad_date',
      feed: 'congress',
      status: 'pending',
      externalId: 'house:20025207:3',
      owner: 'spouse',
      amountRange: '$1,001 - $15,000',
      tradeDate: '2024-07-01',
      notScorableReason: null,
      claimTopic: null,
      callId: null,
      sampled: false,
      wrong: null,
      fetchedTextSnippet: null,
    },
  ]);
  expect(await db.select().from(call)).toEqual([]); // a draft is never published by being stored
});

it('stores a filing that could not be read with just its feed, link and confidence', async () => {
  const { db } = await setup();
  const scan = 'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2013/8216060.pdf';
  await insertDraft(db, { feed: 'congress', kind: 'unparsed_filing', sourceUrl: scan, confidence: 'low', externalId: 'house:8216060' });

  const [saved] = await db.select().from(source);
  expect(saved).toMatchObject({ url: scan, archivedUrl: null, outlet: null, publishedAt: null, excerpt: null });
  const [row] = await db.select().from(draft);
  expect(row).toMatchObject({
    kind: 'unparsed_filing',
    feed: 'congress',
    status: 'pending',
    confidence: 'low',
    externalId: 'house:8216060',
    sourceId: saved.id,
    personId: null,
    assetId: null,
    type: null,
    reason: null,
  });
});

it('the source link a draft is stored under is sourceUrl, whatever link its source carries', async () => {
  const { db, member, msft } = await setup();
  const other = 'https://example.com/another-copy.pdf';
  await insertDraft(db, tradeDraft(member.id, msft.id, { sourceUrl: other }));
  expect((await db.select().from(source))[0].url).toBe(other);
});

it('rejects an external id another draft has, and a failed insert writes nothing', async () => {
  const { db, member, msft } = await setup();
  const first = await insertDraft(db, tradeDraft(member.id, msft.id));
  await expect(insertDraft(db, tradeDraft(member.id, msft.id, { reason: 'unresolved_asset' }))).rejects.toThrow(
    `externalId "house:20025207:3" is already used by draft ${first}`,
  );
  // An unknown person fails at the draft insert, after the source row was written: that row must be rolled back.
  await expect(insertDraft(db, tradeDraft(9999, msft.id, { externalId: 'house:20025207:4' }))).rejects.toThrow();
  expect(await db.select().from(draft)).toHaveLength(1);
  expect(await db.select().from(source)).toHaveLength(1);
});

it('drafts without an external id can repeat', async () => {
  const { db, member, msft } = await setup();
  await insertDraft(db, tradeDraft(member.id, msft.id, { externalId: undefined }));
  await insertDraft(db, tradeDraft(member.id, msft.id, { externalId: undefined }));
  expect(await db.select().from(draft)).toHaveLength(2);
});

it('needs a source link, and refuses call fields the draft table has no column for', async () => {
  const { db, member, msft } = await setup();
  await expect(insertDraft(db, tradeDraft(member.id, msft.id, { sourceUrl: ' ' }))).rejects.toThrow(
    'A draft needs the URL of its source',
  );
  await expect(
    insertDraft(db, tradeDraft(member.id, msft.id, { resolution: false })),
  ).rejects.toThrow("A draft can't hold resolution");
  expect(await db.select().from(draft)).toEqual([]);
  expect(await db.select().from(source)).toEqual([]);
});

it('stores whether a claim moved a deadline; a draft that does not say is stored as not moved', async () => {
  const { db, member } = await setup();
  const claim = (over: Partial<NewDraft>): NewDraft => ({
    feed: 'ceo',
    kind: 'call',
    sourceUrl: 'https://example.com/earnings-call',
    confidence: 'high',
    personId: member.id,
    type: 'claim',
    claimText: 'The robotaxi service opens to the public.',
    claimTopic: 'robotaxi launch',
    deadline: '2021-12-31',
    ...over,
  });
  const moved = await insertDraft(db, claim({ deadlineMoved: true }));
  const stated = await insertDraft(db, claim({ deadlineMoved: false }));
  const silent = await insertDraft(db, claim({}));
  const rows = await db.select({ id: draft.id, deadlineMoved: draft.deadlineMoved }).from(draft).orderBy(draft.id);
  expect(rows).toEqual([
    { id: moved, deadlineMoved: true },
    { id: stated, deadlineMoved: false },
    { id: silent, deadlineMoved: false },
  ]);
});

it('a draft row stored without a kind or status is a pending call draft', async () => {
  const { db } = await setup();
  const [row] = await db.insert(draft).values({}).returning();
  expect(row).toMatchObject({ kind: 'call', status: 'pending' });
});

it('stores a status and the fetched text snippet when given; a draft without them is pending with no snippet', async () => {
  const { db, member, msft } = await setup();
  const plain = await insertDraft(db, tradeDraft(member.id, msft.id));
  const rejected = await insertDraft(
    db,
    tradeDraft(member.id, msft.id, { externalId: 'house:20025207:4', status: 'auto_rejected', fetchedTextSnippet: 'the text around the quote' }),
  );
  const rows = await db.select().from(draft).orderBy(draft.id);
  expect(rows.find((r) => r.id === plain)).toMatchObject({ status: 'pending', fetchedTextSnippet: null });
  expect(rows.find((r) => r.id === rejected)).toMatchObject({ status: 'auto_rejected', fetchedTextSnippet: 'the text around the quote' });
});
