import {
  applyCors,
  checkRateLimit,
  isAllowedGoogleScriptUrl,
  isCrossSiteRequest,
  requireAuth
} from './_auth.js';

const DEFAULT_LEADS_SCRIPT_URL =
  process.env.GOOGLE_LEADS_SCRIPT_URL ||
  'https://script.google.com/macros/s/AKfycbydQHHVFH09ydbP6he_sEa8jhgD1WccWoA9wqWRlv1mDAM6q5o0Nt7PbWuDKI4wxmOs/exec';

const ALLOWED_REDIRECT_HOSTS = new Set(['script.google.com', 'script.googleusercontent.com']);

async function safeFetchGoogleScript(initialUrl) {
  let currentUrl = initialUrl;
  for (let hops = 0; hops < 4; hops++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_REDIRECT_HOSTS.has(parsed.hostname)) {
      throw new Error('Disallowed redirect destination');
    }

    const response = await fetch(currentUrl, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(20000)
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Invalid redirect response');
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw new Error(`Upstream HTTP ${response.status}`);
    }

    return await response.json();
  }
  throw new Error('Too many redirects');
}

export default async function handler(req, res) {
  const originOk = applyCors(req, res, 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(originOk ? 204 : 403).end();
  if (!originOk || isCrossSiteRequest(req)) {
    return res.status(403).json({ success: false, error: 'Cross-origin request forbidden' });
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }
  if (!requireAuth(req, res)) return;
  if (!checkRateLimit(req, 'leads', 30, 60000)) {
    return res.status(429).json({ success: false, error: 'Rate limit exceeded' });
  }

  let scriptUrl = DEFAULT_LEADS_SCRIPT_URL;
  if (req.query?.url) {
    const candidate = String(req.query.url).trim();
    if (!isAllowedGoogleScriptUrl(candidate)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid URL. Only HTTPS Google Apps Script Web App URLs (script.google.com/macros/s/.../exec) are allowed.'
      });
    }
    scriptUrl = candidate;
  }

  try {
    const data = await safeFetchGoogleScript(scriptUrl);
    return res.status(200).json(data);
  } catch (err) {
    console.error('Error in /api/leads proxy:', err.message);
    return res.status(502).json({ success: false, error: 'Unable to fetch leads data from Google Sheet' });
  }
}
