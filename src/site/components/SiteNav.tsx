import Link from 'next/link';
import styles from '../site.module.css';

/** The links at the top of every page. It sits outside each page's `main`. */
export function SiteNav() {
  return (
    <nav aria-label="Site" className={styles.siteNav}>
      <Link href="/" className={styles.siteName}>
        Receipts
      </Link>
      <ul>
        <li>
          <Link href="/leaderboards/overall">Leaderboards</Link>
        </li>
        <li>
          <Link href="/compare">Compare</Link>
        </li>
        <li>
          <Link href="/methodology">Methodology</Link>
        </li>
      </ul>
    </nav>
  );
}
