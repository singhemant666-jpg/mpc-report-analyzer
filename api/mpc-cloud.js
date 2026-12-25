import {
  applyCors,
  checkRateLimit,
  isCrossSiteRequest,
  isValidNumericId,
  isValidYMD,
  requireAuth
} from './_auth.js';

const MPC_BASE = 'https://api.mypainclinicglobal.com';
const MAX_RANGE_DAYS = 366;

function dateDiffDays(startStr, endStr) {
  const s = new Date(`${startStr}T00:00:00Z`).getTime();
  const e = new Date(`${endStr}T00:00:00Z`).getTime();
  return Math.floor((e - s) / 86400000);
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
  if (!checkRateLimit(req, 'mpc-cloud', 40, 60000)) {
    return res.status(429).json({ success: false, error: 'Rate limit exceeded' });
  }

  const { startDate, endDate, branchId, doctorId } = req.query || {};

  if (startDate && !isValidYMD(String(startDate))) {
    return res.status(400).json({ success: false, error: 'Invalid startDate format (expected YYYY-MM-DD)' });
  }
  if (endDate && !isValidYMD(String(endDate))) {
    return res.status(400).json({ success: false, error: 'Invalid endDate format (expected YYYY-MM-DD)' });
  }
  if (startDate && endDate) {
    const diff = dateDiffDays(String(startDate), String(endDate));
    if (diff < 0 || diff > MAX_RANGE_DAYS) {
      return res.status(400).json({ success: false, error: `Date range must be between 0 and ${MAX_RANGE_DAYS} days` });
    }
  }
  if (branchId && String(branchId).trim() && !isValidNumericId(String(branchId))) {
    return res.status(400).json({ success: false, error: 'Invalid branchId' });
  }
  if (doctorId && String(doctorId).trim() && !isValidNumericId(String(doctorId))) {
    return res.status(400).json({ success: false, error: 'Invalid doctorId' });
  }

  const email = process.env.MPC_EMAIL || '';
  const pass = process.env.MPC_PASSWORD || '';
  const staticToken = process.env.MPC_API_TOKEN || '';

  if ((!email || !pass) && !staticToken) {
    return res.status(500).json({
      success: false,
      error: 'MPC API credentials are not configured on the server'
    });
  }

  async function getFreshToken() {
    if (!email || !pass) return staticToken || null;
    try {
      const loginRes = await fetch(`${MPC_BASE}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ email, pass }),
        signal: AbortSignal.timeout(15000)
      });
      const data = await loginRes.json();
      return data?.data?.token || null;
    } catch (err) {
      console.error('Error acquiring MPC token:', err.message);
      return null;
    }
  }

  try {
    let token = await getFreshToken();
    if (!token) {
      return res.status(502).json({ success: false, error: 'Unable to authenticate with upstream MPC API' });
    }

    const buildUrl = () => {
      const url = new URL(`${MPC_BASE}/api/reports/daily-collection`);
      if (startDate) url.searchParams.set('startDate', String(startDate));
      if (endDate) url.searchParams.set('endDate', String(endDate));
      if (branchId && String(branchId).trim()) url.searchParams.set('branchId', String(branchId).trim());
      if (doctorId && String(doctorId).trim()) url.searchParams.set('doctorId', String(doctorId).trim());
      return url.toString();
    };

    const makeRequest = async (authTok) => {
      const headers = { 'Accept': 'application/json' };
      if (authTok) {
        headers['Authorization'] = authTok.startsWith('Bearer ') ? authTok : `Bearer ${authTok}`;
      }
      const response = await fetch(buildUrl(), {
        headers,
        signal: AbortSignal.timeout(20000)
      });
      const json = await response.json();
      return { status: response.status, json };
    };

    let result = await makeRequest(token);

    const isAuthError =
      result.status === 401 ||
      (result.json &&
        (result.json.code === 401 ||
          (typeof result.json.message === 'string' &&
            (result.json.message.toLowerCase().includes('token') ||
              result.json.message.toLowerCase().includes('authorization')))));

    if (isAuthError && email && pass) {
      token = await getFreshToken();
      if (token) {
        result = await makeRequest(token);
      }
    }

    if (result.status >= 500) {
      return res.status(502).json({ success: false, error: 'Upstream MPC API error' });
    }

    return res.status(result.status).json(result.json);
  } catch (err) {
    console.error('Error in Vercel /api/mpc-cloud proxy:', err.message);
    return res.status(502).json({ success: false, error: 'Failed to retrieve records from MPC API' });
  }
}
