import { NextResponse, type NextRequest } from 'next/server';
import { adminConfig, LOGIN_PATH, requestIsAdmin } from '@/admin/session';

/**
 * The request-level gate for /admin (Next 16 calls this file proxy.ts; it was middleware.ts). A closed admin area
 * (no ADMIN_PASSWORD or SESSION_SECRET) answers 404. Without a valid admin cookie everything but the login page
 * redirects to the login. This is only the first check: every admin page and server action calls requireAdmin() itself.
 */
export async function proxy(request: NextRequest) {
  if (!adminConfig()) return new NextResponse(null, { status: 404 });
  const { pathname } = request.nextUrl;
  if (pathname === LOGIN_PATH) return NextResponse.next();
  if (await requestIsAdmin(request, NextResponse.next())) return NextResponse.next();
  return NextResponse.redirect(new URL(LOGIN_PATH, request.url));
}

export const config = { matcher: ['/admin', '/admin/:path*'] };
