/** Ids are Postgres serial (int4) columns; the public call address is /calls/<id>. */
const MAX_ID = 2_147_483_647;

/**
 * The call number a reviewer typed: the number itself, a public call address such as `/calls/123`, or a full URL
 * that ends in it (a trailing slash, a query or a fragment are fine). Null for anything else.
 */
export function parseCallRef(text: string): number | null {
  const t = text.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  const digits = /^\d+$/.test(t) ? t : /(?:^|\/)calls\/(\d+)$/.exec(t)?.[1];
  if (digits === undefined) return null;
  const id = Number(digits);
  return Number.isSafeInteger(id) && id >= 1 && id <= MAX_ID ? id : null;
}
