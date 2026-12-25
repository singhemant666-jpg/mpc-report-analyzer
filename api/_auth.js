import crypto from 'crypto';

// Best-effort in-memory rate limiter (per serverless instance / Node process)
const rateBuckets = new Map();

export function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cache-Control', 'no-store');
}

function getAllowedOrigins(req) {
  const allowed = new Set();
  const host = req.headers?.host;
  if (host) {
    allowed.add(`https://${host}`);
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) {
      allowed.add(`http://${host}`);
    }
  }
  if (process.env.VERCEL_URL) {
    allowed.add(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(',').forEach(o => {
      const trimmed = o.trim();
      if (trimmed) allowed.add(trimmed);
    });
  }
  return allowed;
}

export function applyCors(req, res, methods = 'GET, OPTIONS') {
  applySecurityHeaders(res);
  const origin = req.headers?.origin;
  const allowed = getAllowedOrigins(req);

  if (origin) {
    if (allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      return false;
    }
  }

  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return true;
}

export function isCrossSiteRequest(req) {
  const fetchSite = (req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return true;
  const origin = req.headers?.origin;
  if (origin && !getAllowedOrigins(req).has(origin)) return true;
  return false;
}

export function checkRateLimit(req, key = 'default', maxRequests = 60, windowMs = 60000) {
  const fwd = req.headers?.['x-forwarded-for'];
  const ip = (typeof fwd === 'string' ? fwd.split(',')[0].trim() : '') || req.socket?.remoteAddress || 'unknown';
  const bucketKey = `${key}:${ip}`;
  const now = Date.now();

  let entry = rateBuckets.get(bucketKey);
  if (!entry || now > entry.resetAt) {
    entry = { count: 1, resetAt: now + windowMs };
    rateBuckets.set(bucketKey, entry);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now > v.resetAt) rateBuckets.delete(k);
      }
    }
    return true;
  }

  entry.count += 1;
  return entry.count <= maxRequests;
}

function getSessionSecret() {
  return process.env.SESSION_SECRET || process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN || '';
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function createSessionToken(ttlSeconds = 60 * 60 * 12) {
  const secret = getSessionSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ exp, n: crypto.randomBytes(12).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token) {
  const secret = getSessionSecret();
  if (!secret || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed.exp === 'number' && parsed.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export function parseCookies(req) {
  const out = {};
  const header = req.headers?.cookie;
  if (!header) return out;
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  });
  return out;
}

export function isAuthConfigured() {
  return Boolean(process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN);
}

export function isAuthenticated(req) {
  if (!isAuthConfigured()) return true;

  // 1. Check HttpOnly session cookie
  const cookies = parseCookies(req);
  if (cookies.mpc_session && verifySessionToken(cookies.mpc_session)) {
    return true;
  }

  // 2. Check optional Bearer token for scripts/API integrations
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ') && process.env.PORTAL_ACCESS_TOKEN) {
    const presented = authHeader.slice(7).trim();
    if (timingSafeEqualStr(presented, process.env.PORTAL_ACCESS_TOKEN)) {
      return true;
    }
  }

  return false;
}

export function requireAuth(req, res) {
  if (isAuthenticated(req)) return true;
  res.status(401).json({ success: false, error: 'Authentication required' });
  return false;
}

export function setSessionCookie(res, token, req) {
  const host = req.headers?.host || '';
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const secureFlag = isLocal ? '' : '; Secure';
  res.setHeader(
    'Set-Cookie',
    `mpc_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 12}${secureFlag}`
  );
}

export function clearSessionCookie(res, req) {
  const host = req.headers?.host || '';
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const secureFlag = isLocal ? '' : '; Secure';
  res.setHeader(
    'Set-Cookie',
    `mpc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`
  );
}

export function isValidYMD(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidNumericId(str) {
  return typeof str === 'string' && /^\d{1,10}$/.test(str.trim());
}

export function isAllowedGoogleScriptUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'script.google.com') return false;
    if (!/^\/macros\/s\/[A-Za-z0-9_-]{10,}\/exec$/.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}
