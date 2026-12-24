import crypto from 'node:crypto';

export const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
export const MAX_WHATSAPP_TEXT_LEN = 4096;
const SECRET_KEY_PATTERN = /(authorization|cookie|api[-_]?key|key|token|secret|signature)/i;

export function redactSecrets(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redactSecrets(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function logEvent({ level = 'info', runId, stage, itemId = null, durationMs = null, event, meta = null }) {
  const rec = {
    ts_utc: new Date().toISOString(),
    level,
    run_id: runId || crypto.randomUUID().slice(0, 8),
    stage,
    event,
  };
  if (itemId) rec.item_id = itemId;
  if (durationMs !== null && durationMs !== undefined) rec.duration_ms = Math.round(durationMs);
  if (meta) rec.meta = redactSecrets(meta);
  const line = JSON.stringify(rec);
  if (level === 'error') console.error(line);
  else console.log(line);
  return rec;
}

export function verifyMetaSignature({ rawBody, signatureHeader, appSecret }) {
  if (!appSecret) return { valid: false, reason: 'missing_app_secret' };
  if (!signatureHeader || !rawBody) return { valid: false, reason: 'missing_signature_or_body' };

  const provided = String(signatureHeader).startsWith('sha256=')
    ? String(signatureHeader).slice(7)
    : String(signatureHeader);

  if (!/^[0-9a-fA-F]{64}$/.test(provided)) {
    return { valid: false, reason: 'malformed_signature' };
  }

  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'))
    .digest('hex');

  const ok = crypto.timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
  return { valid: ok, reason: ok ? 'ok' : 'signature_mismatch' };
}

export function computeMessageIdempotencyKey(messageId) {
  return crypto
    .createHash('sha256')
    .update(`meta_whatsapp:${String(messageId)}:reply`)
    .digest('hex');
}

export function createIdempotencyLedger(maxEntries = 1000) {
  const entries = new Map();
  const dlq = [];

  function prune() {
    if (entries.size <= maxEntries) return;
    const oldest = entries.keys().next().value;
    entries.delete(oldest);
  }

  return {
    claim(key, meta = {}) {
      const existing = entries.get(key);
      if (existing && (existing.status === 'COMPLETED' || existing.status === 'IN_PROGRESS')) {
        return { duplicate: true, entry: existing };
      }
      const now = new Date().toISOString();
      const entry = {
        key,
        status: 'IN_PROGRESS',
        attempts: (existing?.attempts || 0) + 1,
        meta: redactSecrets(meta),
        lastError: null,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      entries.set(key, entry);
      prune();
      return { duplicate: false, entry };
    },
    complete(key) {
      const existing = entries.get(key);
      if (!existing) return;
      existing.status = 'COMPLETED';
      existing.updatedAt = new Date().toISOString();
    },
    deadLetter(key, errMsg, summary = null) {
      const now = new Date().toISOString();
      const existing = entries.get(key);
      const record = {
        ...(existing || { key, attempts: 1, createdAt: now }),
        status: 'DLQ',
        lastError: String(errMsg || 'unknown_error').slice(0, 400),
        summary: redactSecrets(summary),
        updatedAt: now,
      };
      entries.set(key, record);
      dlq.push(record);
      if (dlq.length > 100) dlq.shift();
      return record;
    },
    stats() {
      return { tracked: entries.size, dlqCount: dlq.length };
    },
  };
}

export function createConversationMemory({ maxTurns = 8, maxUsers = 300, ttlMs = 6 * 60 * 60 * 1000 } = {}) {
  const store = new Map();

  function getHistory(userId, nowMs = Date.now()) {
    const rec = store.get(userId);
    if (!rec) return [];
    if (nowMs - rec.updatedAt > ttlMs) {
      store.delete(userId);
      return [];
    }
    return [...rec.turns];
  }

  function append(userId, role, text, nowMs = Date.now()) {
    const clean = String(text || '').trim().slice(0, 1200);
    if (!clean) return;
    const rec = store.get(userId);
    const turns = rec && nowMs - rec.updatedAt <= ttlMs ? [...rec.turns] : [];
    turns.push({ role: role === 'model' ? 'model' : 'user', parts: [{ text: clean }] });
    const trimmed = turns.slice(-maxTurns);
    if (store.has(userId)) store.delete(userId);
    store.set(userId, { updatedAt: nowMs, turns: trimmed });
    if (store.size > maxUsers) {
      const oldest = store.keys().next().value;
      store.delete(oldest);
    }
  }

  function clear(userId) {
    store.delete(userId);
  }

  function stats() {
    return { activeUsers: store.size };
  }

  return { getHistory, append, clear, stats };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithRetry(url, init = {}, options = {}) {
  const {
    fetchImpl = fetch,
    sleepImpl = defaultSleep,
    maxAttempts = 4,
    baseDelayMs = 600,
    maxDelayMs = 10000,
    timeoutMs = 25000,
    randomFn = Math.random,
  } = options;

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const signal = init.signal || (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined);
      const resp = await fetchImpl(url, { ...init, signal });

      if (!RETRYABLE_STATUSES.has(resp.status)) {
        return { resp, attempts: attempt };
      }
      if (attempt === maxAttempts) {
        return { resp, attempts: attempt };
      }

      const retryAfterRaw = resp.headers?.get?.('retry-after');
      const retryAfterSec = retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim()) ? Number(retryAfterRaw.trim()) : null;
      const delayMs =
        retryAfterSec !== null
          ? Math.min(retryAfterSec * 1000, maxDelayMs)
          : Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) * (0.5 + randomFn() * 0.5);

      await sleepImpl(Math.max(0, Math.round(delayMs)));
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) throw err;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) * (0.5 + randomFn() * 0.5);
      await sleepImpl(Math.max(0, Math.round(delayMs)));
    }
  }
  throw lastErr || new Error('Retry loop exhausted');
}

export function truncateForWhatsApp(text, maxLen = MAX_WHATSAPP_TEXT_LEN - 80) {
  const clean = String(text || '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trim()}...`;
}

export function buildBusinessSystemPrompt(websiteUrl) {
  return [
    'You are the RxClarity WhatsApp Assistant for patients and caregivers in India.',
    'Reply concisely and warmly in the user’s language (English, Hindi, or Hinglish).',
    'Help users understand prescriptions, medicine timing (OD/BD/TDS/AC/PC/HS/SOS), food rules, side effects, and approximate Indian MRP (₹) vs. generic/Jan Aushadhi savings.',
    'SAFETY RULE: Never diagnose diseases or prescribe new drugs. If a medicine name, strength, or handwriting looks uncertain, explicitly say UNCLEAR and tell the user to verify with their pharmacist or doctor.',
    websiteUrl ? `Website tool for full visual cards & schedule: ${websiteUrl}` : '',
    'Always end prescription breakdowns with a short one-line reminder to confirm with a pharmacist or prescribing doctor before taking any medicine.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildPrescriptionPrompt(caption = '') {
  return [
    'Carefully read this doctor’s prescription photo for a patient in India.',
    'Reply cleanly for WhatsApp (short bullets, readable on mobile):',
    '1) List each medicine clearly as: *Name + Strength* — timing (e.g., 1-0-1) — before/after food — duration (days).',
    '2) Explain what each medicine is for in simple plain English (or match the caption language if Hindi/Hinglish).',
    '3) Give approximate Indian MRP (₹) range and generic estimate when known (label as "est.").',
    '4) Note key safety warnings or red flags (e.g., duplicate paracetamol, antibiotic course completion, weekly Vitamin D3).',
    '5) If ANY handwriting is unclear or ambiguous, mark it *UNCLEAR — confirm with pharmacist* instead of guessing.',
    'Finish with a one-line reminder to verify with a licensed pharmacist or doctor before taking.',
    caption ? `User note/question: ${caption}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
