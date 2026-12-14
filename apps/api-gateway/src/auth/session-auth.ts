import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SubscriptionTier } from '@chronosend/database';

export const SESSION_COOKIE_NAME = 'chronosend_session';

export interface PortalSessionClaims {
  userId: string;
  tier: SubscriptionTier;
  iat: number;
  exp: number;
}

export interface SignPortalSessionInput {
  userId: string;
  tier?: SubscriptionTier;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(input.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function computeHmacSignature(data: string, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(data).digest();
  return base64UrlEncode(digest);
}

/**
 * Signs a zero-dependency HS256 JWT portal session token using `node:crypto`.
 */
export function signPortalSessionToken(
  input: SignPortalSessionInput,
  secret: string,
  ttlSeconds = 3600,
): string {
  if (!secret || secret.length < 16) {
    throw new Error('Portal JWT secret must be at least 16 characters');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims: PortalSessionClaims = {
    userId: input.userId,
    tier: input.tier ?? 'FREE',
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const signature = computeHmacSignature(signingInput, secret);
  return `${signingInput}.${signature}`;
}

/**
 * Verifies an HS256 portal session token using timing-safe comparison.
 * Returns decoded claims or `null` if invalid, forged, or expired.
 */
export function verifyPortalSessionToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): PortalSessionClaims | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  if (!headerB64 || !payloadB64 || !signatureB64) return null;

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = computeHmacSignature(signingInput, secret);
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const providedBuf = Buffer.from(signatureB64, 'utf8');
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const claims = JSON.parse(
      base64UrlDecode(payloadB64).toString('utf8'),
    ) as Partial<PortalSessionClaims>;
    if (
      typeof claims.userId !== 'string' ||
      claims.userId.length === 0 ||
      typeof claims.exp !== 'number' ||
      typeof claims.iat !== 'number'
    ) {
      return null;
    }
    if (claims.exp <= nowSeconds) {
      return null;
    }
    const tier: SubscriptionTier =
      claims.tier === 'PRO' || claims.tier === 'BUSINESS' ? claims.tier : 'FREE';
    return {
      userId: claims.userId,
      tier,
      iat: claims.iat,
      exp: claims.exp,
    };
  } catch {
    return null;
  }
}

export function buildSessionCookie(
  token: string,
  ttlSeconds = 3600,
  secure = process.env.NODE_ENV === 'production',
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(ttlSeconds))}`,
  ];
  if (secure) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(pair.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

export function extractSessionToken(
  headers: Record<string, string | string[] | undefined>,
): { token: string; source: 'bearer' | 'cookie' } | null {
  const authHeaderRaw = headers.authorization ?? headers.Authorization;
  const authHeader = Array.isArray(authHeaderRaw) ? authHeaderRaw[0] : authHeaderRaw;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      return { token, source: 'bearer' };
    }
  }

  const cookieRaw = headers.cookie ?? headers.Cookie;
  const cookieHeader = Array.isArray(cookieRaw) ? cookieRaw.join('; ') : cookieRaw;
  const cookieToken = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
  if (cookieToken) {
    return { token: cookieToken, source: 'cookie' };
  }

  return null;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AuthenticatePortalOptions {
  jwtSecret: string;
  allowedOrigins?: string[];
}

export function authenticatePortalRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  options: AuthenticatePortalOptions,
): PortalSessionClaims | null {
  const extracted = extractSessionToken(
    request.headers as Record<string, string | string[] | undefined>,
  );
  if (!extracted) {
    reply.status(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authentication required. Provide a Bearer token or session cookie.',
    });
    return null;
  }

  // CSRF Origin check for cookie-authenticated mutating requests (T-M7-01)
  if (extracted.source === 'cookie' && MUTATING_METHODS.has(request.method.toUpperCase())) {
    const originHeader = request.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    const hostHeader = request.headers.host;
    const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;

    if (!origin) {
      reply.status(403).send({
        error: 'CSRF_ORIGIN_MISSING',
        message: 'Origin header is required for cookie-authenticated mutating requests.',
      });
      return null;
    }

    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      reply.status(403).send({
        error: 'CSRF_ORIGIN_INVALID',
        message: 'Malformed Origin header.',
      });
      return null;
    }

    const allowed = options.allowedOrigins ?? [];
    const matchesAllowed = allowed.includes(origin);
    const matchesSameHost = Boolean(host && originHost === host);
    if (!matchesAllowed && !matchesSameHost) {
      reply.status(403).send({
        error: 'CSRF_ORIGIN_MISMATCH',
        message: 'Request Origin is not permitted.',
      });
      return null;
    }
  }

  const claims = verifyPortalSessionToken(extracted.token, options.jwtSecret);
  if (!claims) {
    reply.status(401).send({
      error: 'INVALID_SESSION',
      message: 'Session token is invalid or expired.',
    });
    return null;
  }

  return claims;
}
