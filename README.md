# RxClarity WhatsApp AI Bot (Free Setup: Meta Cloud API + Gemini + Render)

Your own production-hardened WhatsApp bot that reads **doctor prescription photos** (including cursive handwriting!) and answers **follow-up questions** in **English, Hindi, or Hinglish** — **no Google Cloud billing card required**.

Built with:
- **Meta WhatsApp Cloud API** (1,000 free service replies/month per business number)
- **Google Gemini API free tier** (`gemini-2.5-flash`)
- **Render Free Web Service** hosting
- **Production hardening built in:**
  - `X-Hub-Signature-256` **HMAC-SHA256** verification on raw request bytes
  - **Per-user conversation memory** (last 8 turns, 6-hour TTL; send `reset` to clear)
  - **Deterministic message-ID idempotency** (Meta retries never send duplicate replies)
  - **Explicit timeouts + `Retry-After` / exponential backoff with jitter** on `429`/`5xx`
  - **Dead-Letter Queue (DLQ)** + secret-redacting structured JSON logs
  - **Prescription photo download & OCR** straight from WhatsApp + link back to your live RxClarity website

---

## Step 1: Get Your Free API Keys
1. **Gemini API Key:** Open [Google AI Studio](https://aistudio.google.com/apikey) → **Create API key**.
2. **Meta WhatsApp Cloud API:**
   - Open [Meta for Developers](https://developers.facebook.com/) → **Create App** → choose **Connect with customers through WhatsApp**.
   - Under **WhatsApp → API Setup**, copy your **Phone Number ID** and **Access Token** *(free test number works right away; for public launch, add a dedicated number + permanent System User token in Business Settings).*
   - Under **App Settings → Basic**, copy your **App Secret** *(used for `X-Hub-Signature-256` security verification)*.

## Step 2: Push This Folder to GitHub
```bash
git remote add origin https://github.com/<YOUR_USERNAME>/rxclarity-whatsapp-bot.git
git branch -M main
git push -u origin main
```
*(Do NOT commit `.env` — `.gitignore` already excludes it.)*

## Step 3: Deploy Free on Render
1. Sign in to [Render](https://render.com/) → **New → Web Service** (or **New → Blueprint** to auto-read `render.yaml`).
2. Connect your GitHub repo and select the **Free** instance type.
3. Add these **Environment Variables** in Render:
   - `GEMINI_API_KEY` — your Google AI Studio key
   - `WHATSAPP_TOKEN` — your Meta Access Token
   - `PHONE_NUMBER_ID` — your Meta Phone Number ID
   - `VERIFY_TOKEN` — any secret word you invent (e.g., `rxclarity_verify_9281`)
   - `WHATSAPP_APP_SECRET` — your Meta App Secret
4. Click **Deploy** and copy your live URL (e.g., `https://rxclarity-whatsapp-bot.onrender.com`).

## Step 4: Connect Webhook in Meta Dashboard
1. Open **Meta App Dashboard → WhatsApp → Configuration → Webhook → Edit**.
2. Set **Callback URL** to `https://<YOUR_RENDER_URL>/webhook`.
3. Set **Verify Token** to the exact `VERIFY_TOKEN` you entered in Render.
4. Click **Verify and Save**, then click **Manage** and subscribe to **`messages`**.

## Step 5: Link Your Website
Copy [website-button-snippet.html](./website-button-snippet.html) (replacing `91XXXXXXXXXX` with your Meta WhatsApp number) — or send me your live Meta WhatsApp number and I'll point **RxClarity** (`https://rxclarity-430599885357.asia-southeast1.run.app`) directly to your own bot!

### Helpful notes
- Render's free tier sleeps after inactivity; the first reply after sleeping can take ~30 s.
- Always remind users that prescription readings must be verified with a licensed pharmacist or doctor.
- Run local automated checks anytime with `npm test`.
