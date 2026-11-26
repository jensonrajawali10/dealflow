'use client';

import styles from '@/site/site.module.css';

/**
 * What a visitor sees when a page fails to load, for example while the database can't be reached. It says nothing
 * about the cause: the error itself goes to the server log, never to the page.
 */
export default function PageError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className={styles.page}>
      <h1 className={styles.title}>This page can’t be shown right now</h1>
      <p className={styles.lede}>
        Something went wrong while loading it. The site may still be being set up. Please try again in a little while.
      </p>
      <p>
        <button type="button" className={styles.button} onClick={() => reset()}>
          Try again
        </button>
      </p>
    </main>
  );
}
