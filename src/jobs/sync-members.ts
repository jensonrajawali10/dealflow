import { getDb } from '../db/client';
import { syncMembers } from '../congress/members';

const BASE = 'https://unitedstates.github.io/congress-legislators';
const FILES = ['legislators-current.yaml', 'legislators-historical.yaml'];
const USER_AGENT = 'dealflow-research/0.1';

async function download(url: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (res.ok) return res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${url} returned ${res.status}`);
  }
}

async function main() {
  const texts: string[] = [];
  for (const file of FILES) {
    texts.push(await download(`${BASE}/${file}`));
    await new Promise((r) => setTimeout(r, 1000)); // at most about 1 request per second
  }
  const { upserted } = await syncMembers(getDb(), texts);
  console.log(`Upserted ${upserted} members of Congress`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
