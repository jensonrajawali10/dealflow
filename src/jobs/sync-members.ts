import { getDb } from '../db/client';
import { syncMembers } from '../congress/members';
import { getText } from '../prices/providers/http';

const BASE = 'https://unitedstates.github.io/congress-legislators';
const FILES = ['legislators-current.yaml', 'legislators-historical.yaml'];
const USER_AGENT = 'dealflow-research/0.1';

async function main() {
  const texts: string[] = [];
  for (const file of FILES) {
    if (texts.length > 0) await new Promise((r) => setTimeout(r, 1000)); // at most about 1 request per second
    texts.push(await getText('congress-legislators', `${BASE}/${file}`, file, { headers: { 'User-Agent': USER_AGENT } }));
  }
  const { upserted, skipped } = await syncMembers(getDb(), texts);
  console.log(`Upserted ${upserted} members of Congress; skipped ${skipped} unreadable entries`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
