import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildBusinessSystemPrompt,
  buildPrescriptionPrompt,
  computeMessageIdempotencyKey,
  createConversationMemory,
  createIdempotencyLedger,
  fetchWithRetry,
  redactSecrets,
  truncateForWhatsApp,
  verifyMetaSignature,
} from '../src/botCore.js';

test('verifyMetaSignature accepts valid raw HMAC-SHA256 signature and rejects tampering', () => {
  const secret = 'meta_app_secret_123';
  const rawBody = Buffer.from('{"object":"whatsapp_business_account"}', 'utf8');
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

  assert.equal(verifyMetaSignature({ rawBody, signatureHeader: sig, appSecret: secret }).valid, true);
  assert.equal(verifyMetaSignature({ rawBody: Buffer.from('tampered'), signatureHeader: sig, appSecret: secret }).valid, false);
  assert.equal(verifyMetaSignature({ rawBody, signatureHeader: null, appSecret: secret }).valid, false);
  assert.equal(verifyMetaSignature({ rawBody, signatureHeader: 'sha256=nothex', appSecret: secret }).reason, 'malformed_signature');
});

test('idempotency ledger skips duplicate message IDs and isolates DLQ failures', () => {
  const ledger = createIdempotencyLedger(10);
  const k1 = computeMessageIdempotencyKey('wamid.HBgM1');
  assert.equal(ledger.claim(k1).duplicate, false);
  assert.equal(ledger.claim(k1).duplicate, true); // in-progress duplicate blocked
  ledger.complete(k1);
  assert.equal(ledger.claim(k1).duplicate, true);

  const k2 = computeMessageIdempotencyKey('wamid.bad');
  ledger.claim(k2);
  ledger.deadLetter(k2, '400 invalid media', { id: 'wamid.bad' });
  assert.equal(ledger.stats().dlqCount, 1);
});

test('conversation memory keeps bounded sliding window and expires stale sessions', () => {
  const mem = createConversationMemory({ maxTurns: 4, maxUsers: 2, ttlMs: 1000 });
  mem.append('u1', 'user', 'm1', 100);
  mem.append('u1', 'model', 'a1', 100);
  mem.append('u1', 'user', 'm2', 100);
  mem.append('u1', 'model', 'a2', 100);
  mem.append('u1', 'user', 'm3', 100);
  assert.equal(mem.getHistory('u1', 200).length, 4);
  assert.equal(mem.getHistory('u1', 200)[0].parts[0].text, 'a1');
  assert.equal(mem.getHistory('u1', 5000).length, 0);
});

test('fetchWithRetry honors Retry-After on 429 and retries 503 but not 401', async () => {
  const delays = [];
  const seq = [429, 503, 200];
  let i = 0;
  const res = await fetchWithRetry(
    'https://example.test',
    {},
    {
      maxAttempts: 4,
      baseDelayMs: 100,
      randomFn: () => 0.5,
      sleepImpl: async (ms) => delays.push(ms),
      fetchImpl: async () => {
        const status = seq[i++];
        return {
          status,
          ok: status === 200,
          headers: new Map(status === 429 ? [['retry-after', '1']] : []),
        };
      },
    }
  );
  assert.equal(res.resp.status, 200);
  assert.equal(res.attempts, 3);
  assert.equal(delays[0], 1000);

  let authCalls = 0;
  const authRes = await fetchWithRetry(
    'https://example.test',
    {},
    {
      maxAttempts: 5,
      fetchImpl: async () => {
        authCalls++;
        return { status: 401, ok: false, headers: new Map() };
      },
    }
  );
  assert.equal(authRes.resp.status, 401);
  assert.equal(authCalls, 1);
});

test('secret redaction, truncation, and prompt safety instructions work', () => {
  const red = redactSecrets({ WHATSAPP_TOKEN: 'EAAG...', nested: { api_key: 'abc', msg: 'ok' } });
  assert.equal(red.WHATSAPP_TOKEN, '[REDACTED]');
  assert.equal(red.nested.api_key, '[REDACTED]');
  assert.equal(red.nested.msg, 'ok');

  const big = 'A'.repeat(5000);
  assert.ok(truncateForWhatsApp(big).length <= 4016);
  assert.ok(buildBusinessSystemPrompt('https://rx.test').includes('pharmacist'));
  assert.ok(buildPrescriptionPrompt('Hindi me samjhao').includes('UNCLEAR'));
});
