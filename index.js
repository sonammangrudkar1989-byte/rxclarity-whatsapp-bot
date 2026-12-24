import crypto from 'node:crypto';
import express from 'express';
import {
  buildBusinessSystemPrompt,
  buildPrescriptionPrompt,
  computeMessageIdempotencyKey,
  createConversationMemory,
  createIdempotencyLedger,
  fetchWithRetry,
  logEvent,
  truncateForWhatsApp,
  verifyMetaSignature,
} from './src/botCore.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const GRAPH_API_VERSION = process.env.GRAPH_API_VERSION || 'v26.0';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const REQUIRE_SIGNATURE = (process.env.REQUIRE_SIGNATURE || 'true').toLowerCase() !== 'false';
const WEBSITE_URL = process.env.WEBSITE_URL || 'https://rxclarity-430599885357.asia-southeast1.run.app';

const ledger = createIdempotencyLedger(1000);
const memory = createConversationMemory({ maxTurns: 8, maxUsers: 300 });

app.disable('x-powered-by');
app.use(
  express.json({
    limit: '5mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

function graphUrl(pathname) {
  return `https://graph.facebook.com/${GRAPH_API_VERSION}/${pathname.replace(/^\/+/, '')}`;
}

async function sendWhatsAppText({ to, body, phoneNumberId, whatsappToken, runId }) {
  const safeBody = truncateForWhatsApp(body);
  const { resp } = await fetchWithRetry(
    graphUrl(`${phoneNumberId}/messages`),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${whatsappToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: safeBody },
      }),
    },
    { maxAttempts: 4, baseDelayMs: 500, timeoutMs: 15000 }
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    logEvent({
      level: 'error',
      runId,
      stage: 'whatsapp_send',
      event: 'send_failed',
      meta: { status: resp.status, detail: errText.slice(0, 180) },
    });
    throw new Error(`WhatsApp Graph send failed (${resp.status})`);
  }
}

async function downloadWhatsAppMedia({ mediaId, whatsappToken }) {
  const { resp: metaResp } = await fetchWithRetry(
    graphUrl(mediaId),
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${whatsappToken}` },
    },
    { maxAttempts: 3, baseDelayMs: 500, timeoutMs: 15000 }
  );
  if (!metaResp.ok) {
    throw new Error(`Failed to fetch media URL (${metaResp.status})`);
  }
  const metaJson = await metaResp.json();
  if (!metaJson?.url) {
    throw new Error('Media metadata missing download URL');
  }

  const { resp: binResp } = await fetchWithRetry(
    metaJson.url,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${whatsappToken}` },
    },
    { maxAttempts: 3, baseDelayMs: 500, timeoutMs: 25000 }
  );
  if (!binResp.ok) {
    throw new Error(`Failed to download media bytes (${binResp.status})`);
  }

  const arrayBuf = await binResp.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length > 6 * 1024 * 1024) {
    throw new Error('Image exceeds 6 MB limit.');
  }
  return {
    mimeType: metaJson.mime_type || binResp.headers?.get?.('content-type') || 'image/jpeg',
    base64: buffer.toString('base64'),
  };
}

async function callGemini({ contents, systemInstruction, apiKey }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const { resp } = await fetchWithRetry(
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 1200,
        },
      }),
    },
    { maxAttempts: 4, baseDelayMs: 700, timeoutMs: 30000 }
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Gemini error (${resp.status}): ${errText.slice(0, 140)}`);
  }

  const json = await resp.json();
  return json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

async function processIncomingMessage(message, runId) {
  const geminiKey = process.env.GEMINI_API_KEY;
  const whatsappToken = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.PHONE_NUMBER_ID;

  if (!geminiKey || !whatsappToken || !phoneNumberId) {
    throw new Error('Missing required env vars (GEMINI_API_KEY, WHATSAPP_TOKEN, or PHONE_NUMBER_ID).');
  }

  const from = message.from;
  const systemInstruction = buildBusinessSystemPrompt(WEBSITE_URL);

  if (message.type === 'text') {
    const userText = String(message.text?.body || '').trim();
    if (!userText) return;

    if (/^\/?(reset|clear|new)$/i.test(userText)) {
      memory.clear(from);
      await sendWhatsAppText({
        to: from,
        body: 'Memory cleared. Send a prescription photo or ask any medicine question anytime.',
        phoneNumberId,
        whatsappToken,
        runId,
      });
      return;
    }

    const history = memory.getHistory(from);
    const contents = [...history, { role: 'user', parts: [{ text: userText.slice(0, 2000) }] }];
    const reply =
      (await callGemini({ contents, systemInstruction, apiKey: geminiKey })) ||
      'Sorry, I could not process that. Please try again with a clearer message.';

    memory.append(from, 'user', userText);
    memory.append(from, 'model', reply);

    await sendWhatsAppText({ to: from, body: reply, phoneNumberId, whatsappToken, runId });
    return;
  }

  if (message.type === 'image' && message.image?.id) {
    const caption = String(message.image?.caption || '').trim();
    const { mimeType, base64 } = await downloadWhatsAppMedia({
      mediaId: message.image.id,
      whatsappToken,
    });

    const prompt = buildPrescriptionPrompt(caption);
    const contents = [
      {
        role: 'user',
        parts: [
          { text: prompt },
          { inline_data: { mime_type: mimeType, data: base64 } },
        ],
      },
    ];

    const reply =
      (await callGemini({ contents, systemInstruction, apiKey: geminiKey })) ||
      'I could not read that prescription image clearly. Please send a bright, straight photo or verify directly with your pharmacist.';

    memory.append(from, 'user', `[Uploaded prescription photo${caption ? `: ${caption}` : ''}]`);
    memory.append(from, 'model', reply);

    const footer = `\n\nFor medicine visuals, ₹ generic savings & daily dose reminders, paste this reply into: ${WEBSITE_URL}`;
    await sendWhatsAppText({
      to: from,
      body: reply + footer,
      phoneNumberId,
      whatsappToken,
      runId,
    });
    return;
  }

  await sendWhatsAppText({
    to: from,
    body: 'Please send a clear prescription *photo* or a *text message* (English, Hindi, or Hinglish) so I can help.',
    phoneNumberId,
    whatsappToken,
    runId,
  });
}

app.get('/', (_req, res) => {
  res.json({
    service: 'RxClarity WhatsApp AI Bot',
    status: 'running',
    health: '/health',
  });
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    graphApiVersion: GRAPH_API_VERSION,
    model: GEMINI_MODEL,
    configured: {
      gemini: Boolean(process.env.GEMINI_API_KEY),
      whatsapp: Boolean(process.env.WHATSAPP_TOKEN && process.env.PHONE_NUMBER_ID),
      verifyToken: Boolean(process.env.VERIFY_TOKEN),
      hmacSignature: Boolean(process.env.WHATSAPP_APP_SECRET),
    },
    ledger: ledger.stats(),
    memory: memory.stats(),
  });
});

// 1. Meta Webhook Verification (GET)
app.get('/webhook', (req, res) => {
  const verifyToken = process.env.VERIFY_TOKEN;
  if (!verifyToken) return res.status(503).send('VERIFY_TOKEN not configured');
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.sendStatus(403);
});

// 2. Receive Incoming WhatsApp Messages (POST)
app.post('/webhook', (req, res) => {
  const runId = crypto.randomUUID().slice(0, 8);
  const appSecret = process.env.WHATSAPP_APP_SECRET;

  if (REQUIRE_SIGNATURE || appSecret) {
    const check = verifyMetaSignature({
      rawBody: req.rawBody,
      signatureHeader: req.get('x-hub-signature-256'),
      appSecret,
    });
    if (!check.valid) {
      logEvent({
        level: 'error',
        runId,
        stage: 'webhook_auth',
        event: 'signature_rejected',
        meta: { reason: check.reason },
      });
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
  }

  // Acknowledge immediately (< 2s) so Meta does not time out or retry-storm
  res.sendStatus(200);

  const messages = req.body?.entry?.[0]?.changes?.[0]?.value?.messages || [];
  for (const message of messages.slice(0, 5)) {
    const msgId = message?.id;
    if (!msgId || !message?.from) continue;

    const key = computeMessageIdempotencyKey(msgId);
    const claim = ledger.claim(key, { type: message.type || 'unknown' });
    if (claim.duplicate) {
      logEvent({ runId, stage: 'webhook_dedup', itemId: msgId.slice(0, 16), event: 'skipped_duplicate' });
      continue;
    }

    const started = Date.now();
    setImmediate(async () => {
      try {
        await processIncomingMessage(message, runId);
        ledger.complete(key);
        logEvent({
          runId,
          stage: 'message_worker',
          itemId: msgId.slice(0, 16),
          durationMs: Date.now() - started,
          event: 'run_complete',
          meta: { type: message.type },
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'worker_failed';
        ledger.deadLetter(key, errMsg, { msgId: msgId.slice(0, 24), type: message.type });
        logEvent({
          level: 'error',
          runId,
          stage: 'message_worker',
          itemId: msgId.slice(0, 16),
          durationMs: Date.now() - started,
          event: 'routed_to_dlq',
          meta: { error: errMsg },
        });
      }
    });
  }
});

app.listen(PORT, () => {
  logEvent({ stage: 'startup', event: 'bot_listening', meta: { port: PORT, graphApiVersion: GRAPH_API_VERSION } });
});
