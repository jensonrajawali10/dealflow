import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import admin from '@/admin/admin.module.css';
import { getDraftDetail } from '@/admin/queries';
import { reasonLabel } from '@/admin/reasons';
import { ReviewForm } from '@/admin/ReviewForm';
import { valuesOf } from '@/admin/review-form';
import { requireAdmin } from '@/admin/session';
import { siteDb } from '@/site/db';
import { safeHref } from '@/site/display';
import styles from '@/site/site.module.css';
import { decideDraft } from '../actions';

/** One draft: its fields in a form, beside the quote, the fetched text and the source links. */
export default async function ReviewDraft({ params }: PageProps<'/admin/review/[draftId]'>) {
  await connection();
  await requireAdmin();
  const { draftId } = await params;
  const detail = /^[1-9]\d{0,8}$/.test(draftId) ? await getDraftDetail(siteDb(), Number(draftId)) : null;
  if (!detail) notFound();
  const { draft, source } = detail;
  const sourceHref = safeHref(source?.url);
  const archivedHref = safeHref(source?.archivedUrl);

  return (
    <main className={`${styles.page} ${admin.wide}`}>
      <p className={styles.back}>
        <Link href={draft.jobId === null ? '/admin/review?job=none' : `/admin/review?job=${draft.jobId}`}>Back to the queue</Link>
      </p>
      <h1 className={styles.title}>Draft {draft.id}</h1>
      <p className={styles.meta}>
        Status: {draft.status}
        {draft.sampled ? ' · sampled for the spot-check' : ''}
        {draft.confidence ? ` · ${draft.confidence} confidence` : ''}
        {draft.reason ? ` · ${reasonLabel(draft.reason)}` : ''}
      </p>

      <div className={admin.columns}>
        <section aria-labelledby="fields">
          <h2 id="fields">Draft</h2>
          {detail.waiting ? (
            <ReviewForm
              action={decideDraft.bind(null, draft.id)}
              initial={valuesOf(draft, source)}
              personName={detail.personName}
              assetName={detail.assetName}
            />
          ) : (
            <p className={styles.notice}>
              {draft.kind === 'call'
                ? `This draft is ${draft.status}, so it is no longer waiting for review.`
                : 'This filing could not be read; it is waiting for the scan reader and can not be reviewed here.'}
            </p>
          )}
        </section>

        <section aria-labelledby="source">
          <h2 id="source">Source</h2>
          <h3>Quote</h3>
          {source?.excerpt ? <blockquote className={styles.quote}>{source.excerpt}</blockquote> : <p className={styles.muted}>No quote.</p>}
          <h3>Fetched text</h3>
          {draft.fetchedTextSnippet ? (
            <pre className={admin.snippet}>{draft.fetchedTextSnippet}</pre>
          ) : (
            <p className={styles.muted}>No fetched text was saved.</p>
          )}
          <h3>Links</h3>
          <ul>
            <li>
              {sourceHref ? (
                <a href={sourceHref} rel="noopener noreferrer" target="_blank">
                  Source page
                </a>
              ) : (
                <span>Source page: {source?.url ? 'not a web link' : 'none'}</span>
              )}
            </li>
            <li>
              {archivedHref ? (
                <a href={archivedHref} rel="noopener noreferrer" target="_blank">
                  Archived copy
                </a>
              ) : (
                <span>Archived copy: {source?.archivedUrl ? 'not a web link' : 'none'}</span>
              )}
            </li>
          </ul>
          {draft.agentNotes && (
            <>
              <h3>Collector notes</h3>
              <p>{draft.agentNotes}</p>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
