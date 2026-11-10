import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { cache } from 'react';
import { PersonCallCard } from '@/site/components/PersonCalls';
import { siteDb } from '@/site/db';
import { assetTitle } from '@/site/display';
import { getAssetPage } from '@/site/queries';
import styles from '@/site/site.module.css';

/** Reads the database on every request (connection(), ruling R10a); once per request for the page and its title. */
const loadAsset = cache(async (rawId: string) => {
  await connection();
  return /^[1-9]\d{0,8}$/.test(rawId) ? getAssetPage(siteDb(), Number(rawId)) : null;
});

export async function generateMetadata({ params }: PageProps<'/assets/[id]'>): Promise<Metadata> {
  const page = await loadAsset((await params).id);
  return { title: page ? `Calls on ${assetTitle(page.asset)}` : 'Asset not found' };
}

/** Every call on one asset: who made it, when, and how it turned out. */
export default async function AssetPage({ params }: PageProps<'/assets/[id]'>) {
  const page = await loadAsset((await params).id);
  if (!page) notFound();
  const { asset, calls } = page;

  return (
    <main className={styles.page}>
      <h1 className={styles.title}>{assetTitle(asset)}</h1>
      <p className={styles.meta}>
        {calls.length} {calls.length === 1 ? 'call' : 'calls'} on this asset, newest first
      </p>
      {calls.length === 0 ? (
        <div className={styles.empty}>
          <p className={styles.emptyTitle}>No calls on this asset yet</p>
        </div>
      ) : (
        <ol className={styles.cards} aria-label="Calls on this asset">
          {calls.map((view) => (
            <li key={view.call.id}>
              <PersonCallCard view={view} />
            </li>
          ))}
        </ol>
      )}
    </main>
  );
}
