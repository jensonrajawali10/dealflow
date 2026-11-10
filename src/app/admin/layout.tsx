import type { Metadata } from 'next';

/** Nothing under /admin is for search engines. The area is not linked from the public site. */
export const metadata: Metadata = { title: 'Admin', robots: { index: false, follow: false } };

export default function AdminLayout({ children }: LayoutProps<'/admin'>) {
  return children;
}
