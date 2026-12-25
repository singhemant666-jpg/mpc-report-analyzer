// ============================================================
// MPC CLINIC - HARDENED LOCAL API SERVER
// ============================================================
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const express = require('express');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Security headers & strict CSP
const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.canvasjs.com https://code.highcharts.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://script.google.com https://script.googleusercontent.com",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

// Strict CORS (same-origin / explicit ALLOWED_ORIGINS only)
function getAllowedOrigins(req) {
  const allowed = new Set();
  const host = req.headers.host;
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(',').forEach(o => {
      const t = o.trim();
      if (t) allowed.add(t);
    });
  }
  return allowed;
}

app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  const allowed = getAllowedOrigins(req);
  if (origin) {
    if (allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else {
      return res.status(403).json({ success: false, error: 'Cross-origin request forbidden' });
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  const fetchSite = (req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return res.status(403).json({ success: false, error: 'Cross-site request forbidden' });
  }
  next();
});

// Rate limiter
const rateBuckets = new Map();
function makeRateLimiter(key, maxRequests, windowMs = 60000) {
  return (req, res, next) => {
    const ip = req.socket?.remoteAddress || 'unknown';
    const bk = `${key}:${ip}`;
    const now = Date.now();
    let entry = rateBuckets.get(bk);
    if (!entry || now > entry.resetAt) {
      entry = { count: 1, resetAt: now + windowMs };
      rateBuckets.set(bk, entry);
      if (rateBuckets.size > 5000) {
        for (const [k, v] of rateBuckets.entries()) {
          if (now > v.resetAt) rateBuckets.delete(k);
        }
      }
      return next();
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      return res.status(429).json({ success: false, error: 'Rate limit exceeded' });
    }
    next();
  };
}

// Optional session authentication (enforced whenever PORTAL_PASSWORD or PORTAL_ACCESS_TOKEN is set)
function getSessionSecret() {
  return process.env.SESSION_SECRET || process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN || '';
}
function isAuthConfigured() {
  return Boolean(process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN);
}
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const h1 = crypto.createHash('sha256').update(a).digest();
  const h2 = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(h1, h2);
}
function createSessionToken(ttlSeconds = 60 * 60 * 12) {
  const secret = getSessionSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ exp, n: crypto.randomBytes(12).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifySessionToken(token) {
  const secret = getSessionSecret();
  if (!secret || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof parsed.exp === 'number' && parsed.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  header.split(';').forEach(p => {
    const idx = p.indexOf('=');
    if (idx === -1) return;
    const k = p.slice(0, idx).trim();
    const v = p.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  });
  return out;
}
function isAuthenticated(req) {
  if (!isAuthConfigured()) return true;
  const cookies = parseCookies(req);
  if (cookies.mpc_session && verifySessionToken(cookies.mpc_session)) return true;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && process.env.PORTAL_ACCESS_TOKEN) {
    if (timingSafeEqualStr(authHeader.slice(7).trim(), process.env.PORTAL_ACCESS_TOKEN)) return true;
  }
  return false;
}
function requireAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  return res.status(401).json({ success: false, error: 'Authentication required' });
}

// Validation helpers
function isValidYMD(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isValidIdentifier(str) {
  return typeof str === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(str);
}
function isValidNumericId(str) {
  return typeof str === 'string' && /^\d{1,10}$/.test(str.trim());
}
function isAllowedGoogleScriptUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'https:' &&
      u.hostname === 'script.google.com' &&
      /^\/macros\/s\/[A-Za-z0-9_-]{10,}\/exec$/.test(u.pathname);
  } catch {
    return false;
  }
}

// MySQL Connection Configuration (loaded strictly from environment variables)
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'mpc_clinic',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 10000,
  dateStrings: true
};

const DEFAULT_TABLE = isValidIdentifier(process.env.DB_TABLE || '')
  ? process.env.DB_TABLE
  : 'daily_collections';

const ALLOWED_TABLES = new Set(
  [DEFAULT_TABLE, ...(process.env.ALLOWED_DB_TABLES || '').split(',').map(t => t.trim())]
    .filter(isValidIdentifier)
);

let pool = null;
function getPool() {
  if (!pool) pool = mysql.createPool(dbConfig);
  return pool;
}

function mapColumnsToExpected(columns) {
  const findCol = (...patterns) => {
    return columns.find(c => {
      const colNorm = c.toLowerCase().replace(/[^a-z0-9]/g, '');
      return patterns.some(p => {
        const patNorm = p.toLowerCase().replace(/[^a-z0-9]/g, '');
        return colNorm === patNorm || colNorm.includes(patNorm);
      });
    });
  };
  return {
    patientName:         findCol('patient_name', 'patientname', 'patient', 'name', 'client_name'),
    patientId:           findCol('patient_id', 'patientid', 'mrn', 'id'),
    packageName:         findCol('package_name', 'packagename', 'package', 'service_name', 'service'),
    doctor:              findCol('consulting_doctor', 'consultingdoctor', 'doctor', 'doctor_name', 'physician'),
    agent:               findCol('agent_name', 'agentname', 'agent', 'counsellor', 'counselor'),
    leadSource:          findCol('lead_source', 'leadsource', 'source', 'lead_type'),
    paymentDate:         findCol('payment_date', 'paymentdate', 'invoice_date', 'date', 'created_at'),
    packageCost:         findCol('package_cost', 'packagecost', 'cost', 'fee'),
    amountPaid:          findCol('amount_paid', 'amountpaid', 'paid', 'amount', 'collection'),
    totalPackageCost:    findCol('total_cost_of_package', 'total_package_cost', 'totalpackagecost', 'total_cost', 'total_amount'),
    outstanding:         findCol('outstanding_amount', 'outstandingamount', 'outstanding', 'balance', 'due_amount'),
    paymentMode:         findCol('payment_mode', 'paymentmode', 'mode', 'method', 'payment_method'),
    invoiceNo:           findCol('invoice_no', 'invoiceno', 'invoice_number', 'bill_no', 'invoice'),
    noOfSessions:        findCol('no_of_sessions', 'noofsessions', 'total_sessions', 'sessions'),
    noOfUsedSessions:    findCol('no_of_used_sessions', 'used_sessions', 'sessions_used', 'used'),
    noOfPendingSessions: findCol('no_of_pending_sessions', 'pending_sessions', 'sessions_pending', 'pending'),
    userplanId:          findCol('userplan_id', 'userplanid', 'plan_id'),
    cartId:              findCol('cart_id', 'cartid'),
    paylogId:            findCol('paylog_id', 'paylogid')
  };
}

// ────────────────────────────────────────────────────────────
// AUTH ENDPOINT
// ────────────────────────────────────────────────────────────
app.get('/api/auth', (req, res) => {
  res.json({ success: true, authRequired: isAuthConfigured(), authenticated: isAuthenticated(req) });
});

app.post('/api/auth', makeRateLimiter('auth', 10), (req, res) => {
  if (!isAuthConfigured()) {
    return res.json({ success: true, authRequired: false, authenticated: true });
  }
  const expected = process.env.PORTAL_PASSWORD || process.env.PORTAL_ACCESS_TOKEN || '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password || !timingSafeEqualStr(password, expected)) {
    return res.status(401).json({ success: false, error: 'Invalid password' });
  }
  const token = createSessionToken();
  const host = req.headers.host || '';
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  res.setHeader(
    'Set-Cookie',
    `mpc_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 12}${isLocal ? '' : '; Secure'}`
  );
  res.json({ success: true, authenticated: true });
});

app.delete('/api/auth', (req, res) => {
  res.setHeader('Set-Cookie', 'mpc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  res.json({ success: true });
});

// ────────────────────────────────────────────────────────────
// 1. HEALTH & DB CHECK (No sensitive configuration leakage)
// ────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: 'online', timestamp: new Date().toISOString() });
});

app.get('/api/test-db', requireAuth, makeRateLimiter('test-db', 10), async (req, res) => {
  try {
    const p = getPool();
    await p.query('SELECT 1 AS ok');
    res.json({ success: true, message: 'Database connection OK' });
  } catch (err) {
    console.error('MySQL test-db error:', err.message);
    res.status(500).json({ success: false, error: 'Database connection failed' });
  }
});

// ────────────────────────────────────────────────────────────
// 2. FETCH DAILY COLLECTIONS (SQLi-safe, validated)
// ────────────────────────────────────────────────────────────
app.get('/api/collections', requireAuth, makeRateLimiter('collections', 40), async (req, res) => {
  try {
    const requestedTable = typeof req.query.table === 'string' && req.query.table.trim()
      ? req.query.table.trim()
      : DEFAULT_TABLE;

    if (!isValidIdentifier(requestedTable) || !ALLOWED_TABLES.has(requestedTable)) {
      return res.status(400).json({ success: false, error: 'Invalid or disallowed table name' });
    }

    const startDate = req.query.startDate ? String(req.query.startDate) : null;
    const endDate = req.query.endDate ? String(req.query.endDate) : null;
    if (startDate && !isValidYMD(startDate)) {
      return res.status(400).json({ success: false, error: 'Invalid startDate (expected YYYY-MM-DD)' });
    }
    if (endDate && !isValidYMD(endDate)) {
      return res.status(400).json({ success: false, error: 'Invalid endDate (expected YYYY-MM-DD)' });
    }

    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50000) : 10000;

    const p = getPool();
    const [colDefs] = await p.query('SHOW COLUMNS FROM ??', [requestedTable]);
    const existingCols = colDefs.map(c => c.Field);
    const colMap = mapColumnsToExpected(existingCols);

    if (!colMap.patientName) {
      return res.status(400).json({ success: false, error: 'Required patient name column not found' });
    }

    const selectParts = [];
    const selectParams = [];
    for (const [key, col] of Object.entries(colMap)) {
      if (col) {
        selectParts.push('?? AS ??');
        selectParams.push(col, key);
      } else {
        selectParts.push('NULL AS ??');
        selectParams.push(key);
      }
    }

    let sql = `SELECT ${selectParts.join(', ')} FROM ??`;
    const params = [...selectParams, requestedTable];
    const conditions = [];

    if (colMap.paymentDate) {
      if (startDate) { conditions.push('?? >= ?'); params.push(colMap.paymentDate, startDate); }
      if (endDate)   { conditions.push('?? <= ?'); params.push(colMap.paymentDate, endDate); }
      if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
      sql += ' ORDER BY ?? DESC';
      params.push(colMap.paymentDate);
    }

    sql += ' LIMIT ?';
    params.push(limit);

    const [rows] = await p.query(sql, params);

    const normalizedRows = rows.map(r => ({
      patientName:         r.patientName ? String(r.patientName).trim() : '',
      patientId:           r.patientId ? String(r.patientId).trim() : '',
      packageName:         r.packageName ? String(r.packageName).trim() : '',
      doctor:              r.doctor ? String(r.doctor).trim() : '',
      agent:               r.agent ? String(r.agent).trim() : '',
      leadSource:          r.leadSource ? String(r.leadSource).trim() : '',
      paymentDate:         r.paymentDate || '',
      packageCost:         parseFloat(r.packageCost) || 0,
      amountPaid:          parseFloat(r.amountPaid) || 0,
      totalPackageCost:    parseFloat(r.totalPackageCost) || 0,
      outstanding:         parseFloat(r.outstanding) || 0,
      paymentMode:         r.paymentMode ? String(r.paymentMode).trim() : '',
      invoiceNo:           r.invoiceNo ? String(r.invoiceNo).trim() : '',
      noOfSessions:        parseInt(r.noOfSessions, 10) || 0,
      noOfUsedSessions:    parseInt(r.noOfUsedSessions, 10) || 0,
      noOfPendingSessions: parseInt(r.noOfPendingSessions, 10) || 0,
      userplanId:          r.userplanId ? String(r.userplanId).trim() : '',
      cartId:              r.cartId ? String(r.cartId).trim() : ''
    }));

    res.json({
      success: true,
      count: normalizedRows.length,
      dateRange: { startDate: startDate || 'All', endDate: endDate || 'All' },
      rows: normalizedRows
    });
  } catch (err) {
    console.error('MySQL Error in /api/collections:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load collection records' });
  }
});

// ────────────────────────────────────────────────────────────
// 3. MPC CLOUD API SERVER-SIDE PROXY (Token never exposed to browser)
// ────────────────────────────────────────────────────────────
const MPC_BASE = 'https://api.mypainclinicglobal.com';
let cachedMpcToken = process.env.MPC_API_TOKEN || null;
let tokenExpiresAt = 0;

async function getActiveMpcToken(forceRefresh = false) {
  if (!forceRefresh && cachedMpcToken && Date.now() < tokenExpiresAt) {
    return cachedMpcToken;
  }
  const email = process.env.MPC_EMAIL || '';
  const pass = process.env.MPC_PASSWORD || '';
  if (!email || !pass) {
    return cachedMpcToken || null;
  }
  try {
    const res = await fetch(`${MPC_BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ email, pass }),
      signal: AbortSignal.timeout(15000)
    });
    const json = await res.json();
    if (json.status === 'success' && json.data && json.data.token) {
      cachedMpcToken = json.data.token;
      tokenExpiresAt = Date.now() + (6 * 3600 * 1000);
      return cachedMpcToken;
    }
    console.error('MPC login failed:', json.message || res.status);
  } catch (err) {
    console.error('MPC login network error:', err.message);
  }
  return cachedMpcToken || null;
}

app.get('/api/mpc-cloud', requireAuth, makeRateLimiter('mpc-cloud', 40), async (req, res) => {
  try {
    const { startDate, endDate, branchId, doctorId } = req.query;
    if (startDate && !isValidYMD(String(startDate))) {
      return res.status(400).json({ success: false, error: 'Invalid startDate (expected YYYY-MM-DD)' });
    }
    if (endDate && !isValidYMD(String(endDate))) {
      return res.status(400).json({ success: false, error: 'Invalid endDate (expected YYYY-MM-DD)' });
    }
    if (startDate && endDate) {
      const diff = Math.floor((new Date(`${endDate}T00:00:00Z`) - new Date(`${startDate}T00:00:00Z`)) / 86400000);
      if (diff < 0 || diff > 366) {
        return res.status(400).json({ success: false, error: 'Date range must be between 0 and 366 days' });
      }
    }
    if (branchId && String(branchId).trim() && !isValidNumericId(String(branchId))) {
      return res.status(400).json({ success: false, error: 'Invalid branchId' });
    }
    if (doctorId && String(doctorId).trim() && !isValidNumericId(String(doctorId))) {
      return res.status(400).json({ success: false, error: 'Invalid doctorId' });
    }

    let token = await getActiveMpcToken();
    if (!token) {
      return res.status(500).json({ success: false, error: 'MPC API credentials not configured on server' });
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
      const response = await fetch(buildUrl(), {
        headers: {
          'Accept': 'application/json',
          'Authorization': authTok.startsWith('Bearer ') ? authTok : `Bearer ${authTok}`
        },
        signal: AbortSignal.timeout(20000)
      });
      const json = await response.json();
      return { status: response.status, json };
    };

    let result = await makeRequest(token);
    const isAuthError = result.status === 401 || (result.json && (result.json.code === 401 ||
      (typeof result.json.message === 'string' && /token|authorization/i.test(result.json.message))));
    if (isAuthError) {
      token = await getActiveMpcToken(true);
      if (token) result = await makeRequest(token);
    }

    if (result.status >= 500) {
      return res.status(502).json({ success: false, error: 'Upstream MPC API error' });
    }
    res.status(result.status).json(result.json);
  } catch (err) {
    console.error('Error in /api/mpc-cloud proxy:', err.message);
    res.status(502).json({ success: false, error: 'Failed to retrieve records from MPC API' });
  }
});

// ────────────────────────────────────────────────────────────
// 4. LOCAL GROQ AI PROXY (/api/ai)
// ────────────────────────────────────────────────────────────
const ALLOWED_AI_MODELS = new Set([
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile'
]);

app.post('/api/ai', requireAuth, makeRateLimiter('ai', 15), async (req, res) => {
  const { prompt, systemPrompt, model } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 50000) {
    return res.status(400).json({ error: 'Valid prompt (max 50,000 chars) is required' });
  }
  if (systemPrompt !== undefined && (typeof systemPrompt !== 'string' || systemPrompt.length > 2000)) {
    return res.status(400).json({ error: 'Invalid system prompt' });
  }
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'AI service is not configured on the server' });
  }
  const selected = typeof model === 'string' && ALLOWED_AI_MODELS.has(model) ? model : 'openai/gpt-oss-120b';
  const modelsToTry = [...new Set([selected, 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'qwen/qwen3.8-27b'])];
  const messages = [];
  if (systemPrompt && systemPrompt.trim()) messages.push({ role: 'system', content: systemPrompt.trim() });
  messages.push({ role: 'user', content: prompt });

  for (const m of modelsToTry) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model: m, messages, max_tokens: 2000 }),
        signal: AbortSignal.timeout(25000)
      });
      const data = await response.json();
      if (response.ok && !data.error && data.choices?.[0]?.message?.content) {
        return res.json({ result: data.choices[0].message.content, modelUsed: m });
      }
    } catch (err) {
      console.warn(`Groq model ${m} error:`, err.message);
    }
  }
  res.status(502).json({ error: 'AI service is temporarily unavailable' });
});

// ────────────────────────────────────────────────────────────
// 5. LOCAL LEADS PROXY (/api/leads) - SSRF protected
// ────────────────────────────────────────────────────────────
const DEFAULT_LEADS_SCRIPT_URL =
  process.env.GOOGLE_LEADS_SCRIPT_URL ||
  'https://script.google.com/macros/s/AKfycbydQHHVFH09ydbP6he_sEa8jhgD1WccWoA9wqWRlv1mDAM6q5o0Nt7PbWuDKI4wxmOs/exec';
const ALLOWED_REDIRECT_HOSTS = new Set(['script.google.com', 'script.googleusercontent.com']);

app.get('/api/leads', requireAuth, makeRateLimiter('leads', 30), async (req, res) => {
  let scriptUrl = DEFAULT_LEADS_SCRIPT_URL;
  if (req.query.url) {
    const candidate = String(req.query.url).trim();
    if (!isAllowedGoogleScriptUrl(candidate)) {
      return res.status(400).json({ success: false, error: 'Only HTTPS Google Apps Script Web App URLs are allowed' });
    }
    scriptUrl = candidate;
  }
  try {
    let currentUrl = scriptUrl;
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
        const loc = response.headers.get('location');
        if (!loc) throw new Error('Invalid redirect');
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return res.json(await response.json());
    }
    throw new Error('Too many redirects');
  } catch (err) {
    console.error('Error in /api/leads proxy:', err.message);
    res.status(502).json({ success: false, error: 'Unable to fetch leads data' });
  }
});

// ────────────────────────────────────────────────────────────
// STATIC FILE ALLOWLIST (Prevents leaking .env, *.js, *.xlsx, etc.)
// ────────────────────────────────────────────────────────────
const PUBLIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/patient-data', 'patient_data.html'],
  ['/patients', 'patient_data.html'],
  ['/patient_data', 'patient_data.html'],
  ['/patient_data.html', 'patient_data.html'],
  ['/only-consultation', 'only_consultation.html'],
  ['/consultations', 'only_consultation.html'],
  ['/only_consultation', 'only_consultation.html'],
  ['/only_consultation.html', 'only_consultation.html'],
  ['/calling_analyzer', 'calling_analyzer.html'],
  ['/calling_analyzer.html', 'calling_analyzer.html'],
  ['/appointment_analyzer', 'appointment_analyzer.html'],
  ['/appointment_analyzer.html', 'appointment_analyzer.html'],
  ['/red_flag_analyzer', 'red_flag_analyzer.html'],
  ['/red_flag_analyzer.html', 'red_flag_analyzer.html'],
  ['/logo.png', 'logo.png'],
  ['/MPC New Logo - 1.png', 'MPC New Logo - 1.png'],
  ['/MPC%20New%20Logo%20-%201.png', 'MPC New Logo - 1.png']
]);

PUBLIC_FILES.forEach((fileName, routePath) => {
  app.get(routePath, (req, res) => {
    const filePath = path.join(__dirname, fileName);
    if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
    res.sendFile(filePath);
  });
});

// Historical MoM JSON is protected by auth when PORTAL_PASSWORD is configured
app.get('/historical_mom_data.json', requireAuth, (req, res) => {
  const filePath = path.join(__dirname, 'historical_mom_data.json');
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
  res.sendFile(filePath);
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Bind strictly to localhost by default so local server is not exposed on the LAN
const PORT = parseInt(process.env.API_PORT, 10) || 3001;
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`\n======================================================`);
  console.log(`MPC Local API Server running at http://${HOST}:${PORT}`);
  console.log(`Auth gate: ${isAuthConfigured() ? 'ENABLED' : 'NOT SET (configure PORTAL_PASSWORD in .env)'}`);
  console.log(`======================================================\n`);
});
