# WhatsApp setup — Meta Business + Cloud API + the Alimenture bot

This guide takes you from nothing to a live WhatsApp bot on your business number,
with the team inbox in **Admin → WhatsApp**. Budget a couple of hours of clicking,
plus **1–5 working days** for Meta's business verification and template reviews.

What you'll end up with:

- Customers message your business number → the bot answers 24×7 (menu, swipeable product
  cards with ➕ / ➖, ordering + Razorpay payment, order tracking, catalogue PDF, delivery/PIN checks,
  your own FAQs).
- Anything the bot shouldn't handle (a person requested, photos of a damaged parcel,
  payment problems, complaints, questions it can't answer) lands in **Admin → WhatsApp → Inbox**
  marked **Needs reply**, and the team replies from there.
- Order confirmations, shipping updates and new-order alerts keep going out as templates.
- **Admin → WhatsApp** also has an **Overview** (messages, chats waiting, delivery rates),
  a **Flow** editor (welcome message, menu options, your own steps and keywords — see below),
  **Templates** (create and delete message templates without leaving the admin) and
  **Campaigns** (send an approved template to customers, chats or leads — now or scheduled). See §8.

---

## 0. Before you start

| You need | Notes |
|---|---|
| A phone number for the bot | Must **not** be registered on the WhatsApp or WhatsApp Business **app**. To reuse an existing number, delete the WhatsApp account on that phone first (WhatsApp → Settings → Account → Delete account). It must receive an SMS or voice call once for the code. A landline works (voice call). |
| A personal Facebook account | Used to log in to Meta Business. Add a second admin later so you're never locked out. |
| Company documents | Certificate of Incorporation, GST certificate or Udyam — the legal name must read **Alimenture Industries Private Limited**. |
| The website on the same name | alimenture.in, with the legal name in the footer (already there). |
| A debit/credit card | Only for business-initiated templates outside the free window (see §9 Costs). |
| Server access | To edit the API's `.env` and restart it (`pm2`). |

---

## 1. Create the Meta Business portfolio

1. Go to **https://business.facebook.com** → **Create an account**.
2. Business name: **Alimenture Industries Private Limited** · your name · a work email you can open.
3. **Settings → Business info**: fill in the legal name, address (Chennai), phone and website `https://alimenture.in`.
4. **Settings → Brand safety → Domains → Add** `alimenture.in` and verify it (DNS TXT record is easiest — your domain registrar's DNS page; or the meta-tag option in the storefront's `index.html`).
5. **Security Center → Business verification → Start verification**. Upload the incorporation/GST document and confirm by email or phone. Meta usually answers within 1–5 working days.

> You can continue with steps 2–7 while verification is pending. Until it's approved you're limited to a small number of business-initiated conversations per day and the display name can't go fully live.

---

## 2. Create the Meta developer app

1. Go to **https://developers.facebook.com** → log in with the same Facebook account → **My Apps → Create app**.
2. Use case: **Connect with customers through WhatsApp** (or "Other" → app type **Business**).
3. App name: `Alimenture WhatsApp` · contact email · **Business portfolio: Alimenture Industries Private Limited**.
4. In the app, open **WhatsApp → API Setup**. Meta creates a **WhatsApp Business Account (WABA)** and a free **test number** for you.

**Quick test (optional, 5 minutes):** on the API Setup page, add your own mobile under "To" (it asks you to verify it), then send the sample `hello_world` message. If it arrives, your app works.

---

## 3. Add your real business number

1. **WhatsApp → API Setup → Add phone number** (or WhatsApp Manager → Phone numbers → Add).
2. **Display name:** `Alimenture` (must match your brand — Meta reviews it). **Category:** Food & Grocery. Description/website: `https://alimenture.in`.
3. Verify the number with the SMS or voice code.
4. Copy two IDs from the API Setup page:
   - **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`
   - **WhatsApp Business Account ID** → `WHATSAPP_BUSINESS_ACCOUNT_ID`

If the number later shows as *pending / not registered* (error `133010`), register it once with a 6-digit PIN of your choice (this becomes its two-step verification PIN — keep it safe):

```bash
curl -X POST "https://graph.facebook.com/v21.0/<PHONE_NUMBER_ID>/register" \
  -H "Authorization: Bearer <WHATSAPP_TOKEN>" -H "Content-Type: application/json" \
  -d '{"messaging_product":"whatsapp","pin":"<6-digit-pin>"}'
```

---

## 4. Create a permanent access token (System User)

The token on the API Setup page expires in 24 hours — don't use it in production.

1. **business.facebook.com → Settings → Users → System users → Add**. Name `alimenture-api`, role **Admin**.
2. Select it → **Assign assets**:
   - **Apps** → `Alimenture WhatsApp` → **Full control**
   - **WhatsApp accounts** → your WABA → **Full control**
3. **Generate new token** → app `Alimenture WhatsApp` → **Token expiration: Never** → permissions:
   - `whatsapp_business_messaging`
   - `whatsapp_business_management`
4. Copy the token **now** (it's shown once) → `WHATSAPP_TOKEN`. Treat it like a password: never paste it in chat, email or git.

---

## 5. App secret, verify token and the webhook

1. **developers.facebook.com → your app → App settings → Basic → App secret → Show** → `WHATSAPP_APP_SECRET`.
   (The API rejects any webhook not signed with this secret.)
2. Make up a long random verify token, e.g. on any machine with Node:
   ```bash
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```
   → `WHATSAPP_VERIFY_TOKEN`.
3. Put the values in the API's `.env` (full list in §7) and restart the API **before** the next step — Meta calls the URL immediately to check it.
4. **App → WhatsApp → Configuration → Webhook → Edit**:
   - Callback URL: `https://alimenture.in/api/whatsapp/webhook`
   - Verify token: the same `WHATSAPP_VERIFY_TOKEN`
   - **Verify and save.** (A failure here = wrong token, API not restarted, or the URL not reachable.)
5. Same page → **Webhook fields → Manage** → subscribe to **messages**.
6. Make sure the app is subscribed to your WhatsApp account: **Admin → WhatsApp → Connection** shows "App subscribed"; if not, click **Subscribe now**.
7. **Switch the app to Live:** top of the app dashboard → **App mode: Live**. Meta asks for a privacy policy URL (`https://alimenture.in/policies/privacy-policy`), an app icon and a category. In Development mode Meta doesn't deliver real customers' messages.

---

## 6. Create the message templates

Templates are needed for messages **you** start (order updates, team alerts) and for replying
after the 24-hour window. **WhatsApp Manager → Account tools → Message templates → Create template**,
category **Utility**, language **English** (code `en`, must match `WHATSAPP_TEMPLATE_LANG`).
Use exactly these names; the variable order is fixed by the code. Add the sample values Meta asks for.

> Meta rejects bodies that **start or end** with a variable — keep the closing lines below.

**`order_confirmed`** → `WHATSAPP_TEMPLATE_CUSTOMER_ORDER` (to the customer when payment succeeds)
```
Hi {{1}}, thank you for shopping with Alimenture! 🎉
Your order {{2}} for {{3}} is confirmed. Expected delivery: {{4}}.
We'll message you here as soon as it ships.
```
Samples: `Asha` · `#AB12CD34` · `₹450` · `3-5 business days`

**`order_status_update`** → `WHATSAPP_TEMPLATE_CUSTOMER_STATUS` (shipped / out for delivery / delivered / refunded)
```
Hi {{1}}, your Alimenture order {{2}} is now {{3}}.
{{4}}
Reply here if you need any help.
```
Samples: `Asha` · `#AB12CD34` · `shipped` · `Delhivery AWB 1490817263 - https://shiprocket.co/tracking/1490817263`

**`new_order_alert`** → `WHATSAPP_TEMPLATE_ADMIN_ORDER` (to `WHATSAPP_ADMIN_NUMBERS` on every paid order)
```
New paid order {{1}} for {{2}}
Customer: {{3}}, {{4}}
Ship to: {{5}}
Items: {{6}}
Delivery: {{7}}
Open Admin → Orders to pack it.
```
Samples: `#AB12CD34` · `₹450` · `Asha R` · `9876543210` · `Chennai, Tamil Nadu - 600002` · `Ragi Brownie 250 g x2` · `Standard`

**`customer_needs_person`** → `WHATSAPP_TEMPLATE_ADMIN_HANDOFF` (optional — pings the team's phones when a customer asks for a person)
```
WhatsApp: {{1}} ({{2}}) needs a person.
Message: {{3}}
Reply from Admin → WhatsApp.
```
Samples: `Asha R` · `+919876543210` · `My parcel arrived damaged`

The `hello_world` template already exists on every new account — the Connection tab's **Send a test message** uses it.

You can create these in **Admin → WhatsApp → Templates → New template** instead (once §7 is done) —
same text, category **Utility**. Approval usually takes minutes to a day. The Templates tab shows each
one's status, and marks the ones the website sends automatically (those can't be deleted from there).

---

## 7. Fill in the API's `.env`

On the server, in the API's `.env` (see `.env.example` for comments):

```ini
WHATSAPP_TOKEN=<system user token, §4>
WHATSAPP_PHONE_NUMBER_ID=<§3>
WHATSAPP_BUSINESS_ACCOUNT_ID=<§3>
WHATSAPP_APP_SECRET=<§5>
WHATSAPP_VERIFY_TOKEN=<§5>
WHATSAPP_ADMIN_NUMBERS=98xxxxxxxx,73xxxxxxxx      # team phones for alerts — not the bot's own number
WHATSAPP_TEMPLATE_LANG=en
WHATSAPP_TEMPLATE_ADMIN_ORDER=new_order_alert
WHATSAPP_TEMPLATE_CUSTOMER_ORDER=order_confirmed
WHATSAPP_TEMPLATE_CUSTOMER_STATUS=order_status_update
WHATSAPP_TEMPLATE_ADMIN_HANDOFF=customer_needs_person  # optional
API_PUBLIC_URL=https://alimenture.in                   # must be https — product photos + catalogue PDF
DOMAIN=https://alimenture.in
ORDER_ALERT_EMAILS=team@…                              # already set for order alerts — hand-over emails use it too
```

Then, on the server (no new npm packages are needed):

```bash
npm run check:env                  # flags anything missing — never prints secrets
npm run backfill:wa-phone          # dry run: how many old orders get a WhatsApp number
npm run backfill:wa-phone -- --apply
pm2 restart alimenture-api --update-env
```

The backfill lets "track my order" find orders placed before the bot existed (new orders get it automatically).

### Check it works

1. **Admin → WhatsApp → Connection** — every required row green, phone number shows with quality **GREEN**, "App subscribed".
2. **Send a test message** → `hello_world` to your own phone.
3. From your phone, message the business number **hi** → you should get the welcome + menu within a second or two. Try *Shop products*, *Track my order*, *catalogue*, a PIN code like `600002`, and "talk to a person".
4. **Admin → WhatsApp → Inbox** shows the chat live; "talk to a person" appears under **Needs reply** and the team inboxes in `ORDER_ALERT_EMAILS` get an email.
5. **Overview** starts counting from the first message — the chart fills in day by day.

---

## 8. Templates and campaigns

### Templates (Admin → WhatsApp → Templates)

**New template** → name, language, **Marketing** (offers, launches, festive greetings) or **Utility**
(order/delivery updates, no promotion), optional text header, the message, optional footer and up to
10 buttons (quick replies, up to 2 website links, 1 call button). Use `{{1}}`, `{{2}}`… for parts
that change per customer and give a realistic example for each — Meta reviews them. The form checks
Meta's rules before submitting (no variable at the very start or end, no gaps like `{{1}}`…`{{3}}`,
header ≤ 60 characters, a link variable only at the end of the URL). Review takes minutes to a day;
the card then shows **Approved** or **Rejected** with Meta's reason. Photo/video headers are created
in WhatsApp Manager — campaigns can still send them (you paste the image link).

Deleting a template removes it from the WhatsApp account; Meta doesn't let you reuse the same name
for 30 days. Templates the website sends automatically (§6) can't be deleted from the admin.

### Campaigns (Admin → WhatsApp → Campaigns)

**New campaign** (or **Use in campaign** on an approved template):

1. **Message** — pick the template and fill each variable with the customer's **first name** (with a
   fallback like "there" when unknown) or the same text for everyone (e.g. `15%`).
2. **Who gets it** — any mix of: *WhatsApp chats* (everyone who messaged you), *Customers* (everyone
   who placed a paid order), *Catalogue leads*, and *Paste numbers* (`Name, 98765 43210` per line).
   Duplicates are merged and **anyone who replied STOP is always skipped**. The live count warns when
   the audience is bigger than your number's daily limit for new conversations.
3. **When** — send now, or schedule up to 30 days ahead (India time; cancel any time before it starts).
4. **Test** — send it to your own phone first.

While sending, the campaign page shows progress; afterwards **Sent / Delivered / Read / Replied
(within 3 days) / Failed** and every recipient's status and error. Messages go out one by one at a
gentle pace (`WHATSAPP_CAMPAIGN_GAP_MS`, default 150 ms ≈ 6 per second). If WhatsApp rejects 10 in a
row (token, payment or account problem) the campaign **pauses** with the reason — fix it and press
**Resume**. A restart of the API resumes a sending campaign automatically and never messages the same
person twice. People who reply appear in the **Inbox** with the campaign message shown in their chat;
people who don't reply stay out of the inbox.

**Rules worth knowing:** only send marketing to people who agreed to hear from you; Meta charges per
marketing message delivered (see §9), limits how many marketing messages one person receives from all
businesses (error `131049`), and lowers your quality rating if many recipients block or report you.

---

## 9. Costs and WhatsApp's rules (good to know)

- **Customer writes first → free.** Every reply (bot or team) within **24 hours** of the customer's last
  message is free and can be any text, list, button or photo.
- **After 24 hours** only an approved **template** can be sent (the inbox switches to "Send template").
  Business-initiated templates are charged per message by Meta at India rates — utility (order updates)
  is cheap, marketing costs more. Current prices: Meta's "Pricing" page for WhatsApp Business Platform.
- **Quality rating** (Connection tab) drops if many people block or report you. Never send promotions to
  people who didn't opt in; the bot honours **STOP** (and **START** to re-subscribe).
- **Messaging limit** (Connection tab) caps how many customers you can *start* conversations with per
  24 hours. It starts low for new accounts (around 250) and rises automatically after business
  verification and with good quality. Replies to customers who wrote first don't count.

---

## 10. Troubleshooting

| Symptom | Likely cause → fix |
|---|---|
| "Verify and save" fails in Meta | `WHATSAPP_VERIFY_TOKEN` differs, API not restarted, or `https://alimenture.in/api/whatsapp/webhook` unreachable. API log: `whatsapp.webhook_verify_failed`. |
| Webhook verified but no messages arrive | App not subscribed to the WABA (Connection tab → **Subscribe now**), **messages** field not subscribed, or app still in **Development** mode. |
| API log `whatsapp.webhook_bad_signature` | `WHATSAPP_APP_SECRET` is wrong (copy it again from App settings → Basic). |
| API log `whatsapp.webhook_not_configured` | `WHATSAPP_APP_SECRET` is empty. |
| Connection tab: "Meta rejected the credentials" / error `190` | Token expired or missing permissions — regenerate the System User token with **Never** expiry (§4). |
| `131030` recipient not in allowed list | Still on the test number in development — add the recipient on API Setup, or use your real number. |
| `131047` / "More than 24 hours…" | Customer service window closed → use **Send template** in the inbox. |
| `132001` template does not exist | Name or language in `.env` doesn't match an **approved** template. |
| `133010` number not registered | Register the number with a PIN (§3). |
| Product cards arrive without photos | `API_PUBLIC_URL` must be `https://…`, and product photos must be JPEG/PNG (WebP can't be shown by WhatsApp — the bot then sends the card without the photo). |
| Catalogue not sent as a PDF | `API_PUBLIC_URL` must be `https://…` (Meta downloads the file from it). |
| Templates / Campaigns tab: "Set WHATSAPP_BUSINESS_ACCOUNT_ID" | Add the WhatsApp Business Account ID (§3) to `.env` and restart. |
| Template **Rejected** | Read the reason on the card. Common: variable at the start/end, vague examples, promotional wording in a Utility template. Fix and create it again under a new name. |
| Campaign **Paused** | 10 failures in a row — the red banner shows WhatsApp's error (expired token `190`, payment method `131042`, account restricted). Fix it, then **Resume**. |
| Many campaign messages fail with `131049` | Meta limits marketing messages per person to keep engagement healthy — not a bug; try again in a few days. |
| Campaign messages fail with `131026` | That number isn't on WhatsApp (or can't receive the message). |
| Paid on WhatsApp but the order stays "awaiting payment" | Tick **payment_link.paid** on the Razorpay webhook (see *Ordering on WhatsApp*). The 5-minute payment check also catches it. |
| "WhatsApp ordering works for Indian mobile numbers" | Orders need an Indian mobile for the courier — customers on foreign numbers order on the website. |
| Scheduled campaign didn't start | The API must be running at that time; it checks every minute and catches up after a restart. |

---

## Ordering on WhatsApp

Customers can buy without leaving WhatsApp:

1. **Find a product** — *Shop products* (All products / Featured / a category), *Search products* or just
   type `search ragi` / `do you have ghee`. Products arrive as **swipeable cards** (photo, name, size,
   price, MRP) — one card per size in stock, 10 per message, then **Show more**. If a product has no
   JPEG/PNG photo, or WhatsApp refuses the cards, the bot sends a tap-to-open list instead.
2. **Quantity** — **➕ Add** / **➖ Remove** on each card adds or removes one; after each tap the
   customer sees how many are in the cart and the total, with **✅ Checkout**, **🧺 View cart** and
   **🔢 Change qty** (type a number; 0 removes it). Never more than is in stock (max 50 per item).
3. **Cart** — *My cart* / type `cart`: edit, empty, or **Checkout**.
4. **Checkout** — the PIN code first: the bot runs the **same delivery check and fee as the website**
   (your PIN rules, Shiprocket couriers, parcel weight) and says if it can't deliver. Then name, house /
   street / area, and city (state comes from the PIN). Next time the saved address is one tap.
5. **Pay** — the bot creates the order (stock is held for 30 minutes) and sends a **Pay ₹…** button that
   opens a **Razorpay payment link** (UPI, cards, netbanking).
6. **Confirmed** — when Razorpay reports the payment, the order is confirmed exactly like a website order
   (Shiprocket, team email, Admin → Orders with a green **WhatsApp** badge) and the customer gets the
   confirmation in the chat with a **Track order** button. If they don't pay in 30 minutes the items are
   released and the bot tells them; their cart is kept.

**One-time Razorpay setting (required):** Razorpay Dashboard → **Settings → Webhooks** → edit the
webhook that points to `https://alimenture.in/api/orders/razorpay/webhook` → tick **payment_link.paid**
(keep payment.captured, order.paid, payment.authorized and the refund events) → Save. Without it,
WhatsApp payments are still picked up by the 5-minute payment check, just more slowly.

WhatsApp orders have no customer email, so order emails go to the team only; Shiprocket gets the shop's
`SHIPROCKET_EMAIL` as the billing email. Coupons and the faster delivery option are website-only for now.

## Changing what the bot says (Admin → WhatsApp → Flow)

The **Flow** tab shows the whole conversation as a map, with a phone preview of whatever you click:

- **Welcome & main menu** — the welcome text (`{name}` = first name) and up to 10 menu options, in order.
  Each option *goes to* a ready-made block (Shop products, Track my order, Catalogue, Delivery & PIN,
  Talk to our team) or to one of **your steps**.
- **Your steps** — the bot sends your message, then: nothing more, **options** (≤ 3 show as buttons,
  more as a list; each option goes somewhere), a **website button**, or **hand to team** (the chat
  lands in *Needs reply*). Choose **＋ New step…** in any "goes to" box to create one on the spot.
- **Keywords** — words like `hamper, gift box` that jump straight to a step when a customer types them
  (checked before the built-in answers; whole words, English letters).

Saved changes apply to the next message a customer sends. **Original menu** puts the default back.
The catalogue switch in *Bot settings* still hides the Catalogue option.

## How the bot decides (for the team)

| Customer sends | Bot does |
|---|---|
| hi / vanakkam / menu | Welcome message + main menu, as set on the **Flow** tab (default: Shop · Track order · Catalogue · Delivery · Talk to our team) |
| One of your **Flow keywords** | Jumps to that step (before any of the rows below) |
| Taps *Shop products* | Categories → swipeable product cards (photo, price, MRP) with **➕ Add / ➖ Remove** |
| track / where is my order / an order no. | Orders placed **with that same WhatsApp number** only (status, courier, AWB, tracking link). An order number from another number is never revealed. |
| catalogue / price list / pdf | Sends the catalogue PDF and saves the customer in **Admin → Leads** (WhatsApp badge) |
| A 6-digit PIN code | Delivery availability, fee and time for that PIN |
| A question | Admin FAQs → built-in answers → otherwise hands over to the team |
| Photo / video / document | Hands over ("we've received your photo") — e.g. damaged-parcel photos for returns |
| Payment problem or complaint | Apologises and hands over straight away |
| Damaged / wrong / expired item | Sends the returns policy **and** flags the chat for the team |
| "talk to a person" / agent / customer care | Hands over (away message outside business hours) |
| STOP / START | Opts out of / back in to promotional messages |

**Handed-over chats:** the bot stays quiet for that customer until someone clicks **Resolve**, or until
nobody from the team has acted for *humanTimeoutHours* (Bot settings, default 12). A customer can always
type **menu** to get the bot back. Replying from the inbox takes the chat over automatically.
