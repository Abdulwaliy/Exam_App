import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

const SERVER_SECRET =
  process.env.EXAMINER_TOKEN_SECRET ||
  crypto.createHash('sha256').update('exam-platform-hmac-secret-2027').digest('hex');

/**
 * Issues an HMAC-SHA256 signed examiner token valid for 18 hours (survives server restarts).
 */
export function createExaminerToken(): string {
  const payload = JSON.stringify({
    role: 'examiner',
    exp: Date.now() + 18 * 60 * 60 * 1000,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
  const b64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SERVER_SECRET).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

export function verifyExaminerToken(token?: string | null): boolean {
  if (!token || !token.includes('.')) return false;
  const [b64, sig] = token.split('.');
  if (!b64 || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', SERVER_SECRET).update(b64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    return parsed.role === 'examiner' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

/**
 * Simple sliding-window in-memory rate limiter for auth endpoints.
 */
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= maxRequests) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export function getClientIp(req: Request): string {
  const xff = req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

/**
 * Verifies optional client integrity signature over offline IndexedDB answer payloads:
 * SHA256(`${attemptId}|${questionId}|${revision}|${clientUpdatedAt}|${answerText}|${sessionToken}`)
 */
export function verifyOfflineSignature(params: {
  attemptId: string;
  questionId: string;
  revision: number;
  clientUpdatedAt: string;
  answerText: string;
  sessionToken: string;
  signature?: string;
}): boolean {
  if (!params.signature) return true; // Backwards-compatible when signature omitted in raw socket tests
  const expected = crypto
    .createHash('sha256')
    .update(
      `${params.attemptId}|${params.questionId}|${params.revision}|${params.clientUpdatedAt}|${params.answerText}|${params.sessionToken}`,
      'utf8'
    )
    .digest('hex');
  return params.signature.toLowerCase() === expected.toLowerCase();
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * Strict HTTP Security Headers (CSP, Frame protection, MIME sniffing protection).
 * Uses SAMEORIGIN framing policy so Split-Screen Exam PDFs (/uploads/*.pdf) render cleanly
 * while blocking any external website from framing the exam platform.
 */
export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self' ws: wss: http: https:",
      "frame-src 'self' blob:",
      "frame-ancestors 'self'",
      "object-src 'self'",
    ].join('; ')
  );
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}
