import { createHash } from 'node:crypto';

/**
 * Who a visitor is, for the limits on the admin sign-in and the public flag form: the first address of
 * x-forwarded-for, else x-real-ip, else "unknown", stored only as sha256(secret:address) in hex. The address itself
 * is never kept.
 */
export function visitorOf(headers: { get(name: string): string | null }, secret: string): string {
  const address = headers.get('x-forwarded-for')?.split(',')[0]?.trim() || headers.get('x-real-ip')?.trim() || 'unknown';
  return createHash('sha256').update(`${secret}:${address}`).digest('hex');
}
