import {
  applyCors,
  checkRateLimit,
  clearSessionCookie,
  createSessionToken,
  isAuthConfigured,
  isAuthenticated,
  isCrossSiteRequest,
  setSessionCookie,
  timingSafeEqualStr
} from './_auth.js';

export default async function handler(req, res) {
  const originOk = applyCors(req, res, 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(originOk ? 204 : 403).end();
  if (!originOk || isCrossSiteRequest(req)) {
    return res.status(403).json({ success: false, error: 'Cross-origin request forbidden' });
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      success: true,
      authRequired: isAuthConfigured(),
      authenticated: isAuthenticated(req)
    });
  }

  if (req.method === 'DELETE') {
    clearSessionCookie(res, req);
    return res.status(200).json({ success: true });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  if (!checkRateLimit(req, 'auth', 10, 60000)) {
    return res.status(429).json({ success: false, error: 'Too many login attempts. Please wait a minute.' });
  }

  if (!isAuthConfigured()) {
    return res.status(200).json({ success: true, authRequired: false, authenticated: true });
  }

  const expected = process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN || '';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const password = typeof body.password === 'string' ? body.password : '';

  if (!password || !timingSafeEqualStr(password, expected)) {
    return res.status(401).json({ success: false, error: 'Invalid password' });
  }

  const token = createSessionToken();
  setSessionCookie(res, token, req);
  return res.status(200).json({ success: true, authenticated: true });
}
