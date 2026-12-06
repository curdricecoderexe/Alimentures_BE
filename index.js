const express = require("express");
const app = express();
require("dotenv").config();
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const morgan = require("morgan");
const { v4: uuidv4 } = require("uuid");
const rateLimit = require("express-rate-limit");
const http = require('http');
const { Server } = require('socket.io');

const log = require('./lib/logger');
const { LIMITS } = require('./config/constants');
const { notFound, errorHandler } = require('./middlewares/errorHandler');

// ─── 1. ENVIRONMENT ───────────────────────────────────────────────────────────
// NODE_ENV is informational only — the security controls below do NOT depend on
// it — but it decides which env vars are mandatory.
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;

// Supported runtimes (package.json "engines", .nvmrc). Others may work but are untested.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 20 || NODE_MAJOR > 24) {
  log.warn('boot.unsupported_node', { version: process.versions.node, supported: '20–24 (use the .nvmrc version)' });
}

const requiredEnvs = [
  "PORT",
  "FIREBASE_SERVICE_ACCOUNT_JSON",
  "FIREBASE_WEB_API_KEY",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
];
// Fail closed on these only in production (local dev has safe fallbacks).
const prodRequiredEnvs = [
  "CORS_ORIGIN",
  "OTP_PEPPER",
  "RESERVATION_CLEANUP_SECRET",
];
const missingEnvs = [
  ...requiredEnvs,
  ...(IS_PROD ? prodRequiredEnvs : []),
].filter((env) => !process.env[env]);
if (missingEnvs.length > 0) {
  log.error('boot.missing_env', { missing: missingEnvs, env: process.env.NODE_ENV });
  process.exit(1);
}

// Transactional email (OTP, password reset) is disabled without SMTP creds — warn
// loudly at boot rather than silently returning "code sent" for mail that never goes out.
const smtpMissing = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter((e) => !process.env[e]);
if (smtpMissing.length > 0) {
  log.warn('boot.smtp_not_configured', {
    missing: smtpMissing,
    note: 'Registration OTP and password-reset emails will NOT be delivered.',
  });
}

if (String(process.env.ADMIN_LOGIN_OTP || '').trim().toLowerCase() === 'off') {
  log.warn('boot.admin_login_otp_off', {
    note: 'Admin 2FA is OFF — admins sign in with password only. Remove ADMIN_LOGIN_OTP=off to turn it back on.',
  });
}
const otpSkipCount = String(process.env.LOGIN_OTP_SKIP_EMAILS || '').split(/[,;\s]+/).filter(Boolean).length;
if (otpSkipCount > 0) {
  log.warn('boot.login_otp_skip_emails', {
    accounts: otpSkipCount,
    note: 'These accounts sign in without the emailed code. Remove LOGIN_OTP_SKIP_EMAILS to turn 2FA back on for them.',
  });
}

// Shiprocket is optional — without it, orders are fulfilled manually via status updates.
const shiprocketMissing = ['SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD', 'SHIPROCKET_PICKUP_LOCATION', 'SHIPROCKET_PICKUP_PINCODE']
  .filter((e) => !process.env[e]);
if (shiprocketMissing.length > 0) {
  log.warn('boot.shiprocket_not_configured', {
    missing: shiprocketMissing,
    note: 'Shiprocket shipping is DISABLED — PIN serviceability checks and automatic shipment creation are off.',
  });
} else if (!process.env.SHIPROCKET_WEBHOOK_TOKEN) {
  log.warn('boot.shiprocket_webhook_not_configured', { note: 'Set SHIPROCKET_WEBHOOK_TOKEN to receive live tracking updates.' });
}

// The two-way WhatsApp bot needs the webhook secrets on top of the send credentials.
if (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
  const waMissing = ['WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'].filter((e) => !process.env[e]);
  if (waMissing.length) {
    log.warn('boot.whatsapp_bot_not_configured', {
      missing: waMissing,
      note: 'WhatsApp order alerts work, but incoming messages (bot + inbox) are OFF. See docs/WHATSAPP_SETUP.md.',
    });
  }
}

// Number of proxy hops in front of the app, so req.ip / rate-limit keys resolve
// to the real client IP. 1 = a single nginx (or Render). 2 = Cloudflare -> nginx.
// Set TRUST_PROXY_HOPS to match your edge. Never leave this higher than reality:
// an over-count lets a client spoof X-Forwarded-For and bypass rate limits.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);
// Plain key=value query strings only — no `q[$ne]=` style nested objects.
app.set('query parser', 'simple');

// ─── 2. SECURITY HEADERS ──────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://checkout.razorpay.com"],
      frameSrc: ["'self'", "https://api.razorpay.com", "https://checkout.razorpay.com"],
    },
  },
}));

// gzip JSON responses — catalogue payloads carry inline base64 images.
app.use(compression());

// ─── 3. REQUEST ID (server-generated only — inbound header is ignored) ─────────
app.use((req, res, next) => {
  req.id = uuidv4();
  res.setHeader('X-Request-ID', req.id);
  next();
});

// ─── 3b. BLUE TEAM TELEMETRY + IP BLOCKLIST (lib/securityMonitor.js) ─────────
// Tap first so blocked and rate-limited requests are still seen; the blocklist
// then refuses listed IPs before CORS, parsing or any route runs.
const security = require('./lib/securityMonitor');
log.subscribe(security.onLog);
app.use('/api', security.requestTap);
app.use('/api', security.blockMiddleware);

// ─── 4. ACCESS LOG ────────────────────────────────────────────────────────────
if (process.env.LOG_LEVEL !== 'silent') {
  morgan.token('id', (req) => req.id);
  app.use(morgan(':id :method :url :status :res[content-length] - :response-time ms', {
    stream: { write: (line) => process.stdout.write(line) },
  }));
}

// ─── 5. CORS (fail closed against an explicit allow-list, every environment) ───
// IMPORTANT: set CORS_ORIGIN in the deployment env. The fallback below is a
// best-effort guess and may not match the real production frontend domain.
const DEV_ORIGINS = ['http://localhost:5173', 'http://localhost:3000'];
const PROD_ORIGINS = [
  'https://alimenture.in',
  'https://www.alimenture.in',
];
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : (IS_PROD ? PROD_ORIGINS : [...DEV_ORIGINS, ...PROD_ORIGINS]);

if (IS_PROD && !process.env.CORS_ORIGIN) {
  log.warn('cors.no_explicit_origin', { using: allowedOrigins });
}

const corsOptions = {
  origin(origin, callback) {
    // Non-browser clients (curl, server-to-server, health checks) send no Origin.
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
};
app.use(cors(corsOptions));

// ─── 6. BODY PARSING ──────────────────────────────────────────────────────────
// The Razorpay webhook MUST see the raw bytes for HMAC verification — mount it
// before any JSON parser.
app.use('/api/orders/razorpay/webhook', express.raw({ type: '*/*', limit: '1mb' }));
// Same for Meta's WhatsApp webhook (X-Hub-Signature-256 is an HMAC of the raw body).
app.use('/api/whatsapp/webhook', express.raw({ type: '*/*', limit: '3mb' }));

// Shiprocket's webhook (incl. its panel "Test" button) doesn't always send a JSON
// content type. It's authenticated by its x-api-key token, so accept any type
// and parse the body as JSON, falling back to form fields.
app.use('/api/shipping/webhook', express.text({ type: () => true, limit: '1mb' }), (req, _res, next) => {
  if (typeof req.body !== 'string') return next();
  const raw = req.body.trim();
  try {
    req.body = raw ? JSON.parse(raw) : {};
  } catch {
    req.body = Object.fromEntries(new URLSearchParams(raw));
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
  return next();
});

// Routes that legitimately carry inline base64 images (catalogue media, cart
// item thumbnails, delivery proof-of-delivery photos). The first parser to
// populate req.body wins.
const largeJson = express.json({ limit: LIMITS.JSON_BODY_WITH_IMAGE });
['/api/products', '/api/super-grains', '/api/hero-slides', '/api/settings', '/api/orders',
  '/api/blog', // article cover images
  '/api/appearance', // customisable background images
  '/api/admin/delivery'] // CSV / bulk PIN-code import payloads
  .forEach((p) => app.use(p, largeJson));

app.use(express.json({ limit: LIMITS.JSON_BODY }));
app.use(express.urlencoded({ extended: false, limit: LIMITS.JSON_BODY }));

// Input-shape guards (see middlewares/requestGuards.js).
const { rejectOperatorQuery, requireJsonBody } = require('./middlewares/requestGuards');
app.use('/api', rejectOperatorQuery);
app.use('/api', requireJsonBody([
  { path: /^\/api\/orders\/razorpay\/webhook$/, types: /.*/ },            // raw bytes for HMAC
  { path: /^\/api\/catalogue\/admin\/(fssai\/)?file$/, types: /^application\/pdf\b/ }, // catalogue / FSSAI upload
  { path: /^\/api\/shipping\/webhook$/, types: /.*/ },                     // any type — token-authenticated
  { path: /^\/api\/whatsapp\/webhook$/, types: /.*/ },                     // raw bytes for HMAC
]));

// ─── 7. RATE LIMITING ─────────────────────────────────────────────────────────
// A generous catch-all; the tight per-route limiters (middlewares/rateLimiters.js)
// are the real control on sensitive endpoints.
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.GLOBAL_RATE_MAX) || 1000,
  message: { success: false, error: "Too many requests from this IP, please try again later." },
  // Analytics beacons (one per click/page) have their own per-minute + daily
  // limiters (routes/analyticsRoutes.js). Counting them here let an active
  // shopper exhaust the budget and get 429s on the catalogue itself.
  skip: (req) => req.method === 'POST' && req.path.startsWith('/analytics/'),
  // Don't advertise the limit/remaining budget; a 429 still carries Retry-After.
  standardHeaders: false,
  legacyHeaders: false,
});
app.use("/api", globalLimiter);

// Let browsers briefly reuse anonymous catalogue reads (storefront browsing).
// Signed-in requests can see drafts/private items, so they are never cached.
const PUBLIC_CACHE_PATHS = ['/api/products', '/api/hero-slides', '/api/super-grains', '/api/appearance', '/api/blog'];
const { ID_COOKIE, REFRESH_COOKIE } = require('./lib/session');
app.use(PUBLIC_CACHE_PATHS, (req, res, next) => {
  const cookies = req.headers.cookie || '';
  const signedIn = req.headers.authorization || cookies.includes(`${ID_COOKIE}=`) || cookies.includes(`${REFRESH_COOKIE}=`);
  if (req.method === 'GET' && !signedIn) {
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  } else {
    res.set('Cache-Control', 'private, no-store');
  }
  res.vary('Authorization');
  res.vary('Cookie');
  next();
});

// ─── 8. ROUTES ────────────────────────────────────────────────────────────────
const productRoutes = require("./routes/productRoutes");
const userRoutes = require("./routes/userRoutes");
const orderRoutes = require("./routes/orderRoutes");
const chatRoutes = require("./routes/chatRoutes");
const settingsRoutes = require("./routes/settingsRoutes");
const superGrainsRoutes = require("./routes/superGrainsRoutes");
const heroSlideRoutes = require("./routes/heroSlideRoutes");
const analyticsRoutes = require("./routes/analyticsRoutes");
const couponRoutes = require("./routes/couponRoutes");
const addressRoutes = require("./routes/addressRoutes");
const wishlistRoutes = require("./routes/wishlistRoutes");
const reviewRoutes = require("./routes/reviewRoutes");
const cartRoutes = require("./routes/cartRoutes");
const clientErrorRoutes = require("./routes/clientErrorRoutes");
const deliveryRoutes = require("./routes/deliveryRoutes");
const adminDeliveryRoutes = require("./routes/adminDeliveryRoutes");
const appearanceRoutes = require("./routes/appearanceRoutes");
const shippingRoutes = require("./routes/shippingRoutes");
const homeVideoRoutes = require("./routes/homeVideoRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const catalogueRoutes = require("./routes/catalogueRoutes");
const newsletterRoutes = require("./routes/newsletterRoutes");
const blogRoutes = require("./routes/blogRoutes");
const hamperRoutes = require("./routes/hamperRoutes");
const whatsappRoutes = require("./routes/whatsappRoutes");

app.use("/api/users", userRoutes);
app.use("/api/products", productRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/super-grains", superGrainsRoutes);
app.use("/api/hero-slides", heroSlideRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/client-errors", clientErrorRoutes);
app.use("/api/security", require("./routes/securityRoutes"));
app.use("/api/delivery", deliveryRoutes);
app.use("/api/admin/delivery", adminDeliveryRoutes);
app.use("/api/appearance", appearanceRoutes);
app.use("/api/shipping", shippingRoutes);
app.use("/api/home-video", homeVideoRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/catalogue", catalogueRoutes);
app.use("/api/newsletter", newsletterRoutes);
app.use("/api/blog", blogRoutes);
app.use("/api/hampers", hamperRoutes);
app.use("/api/whatsapp", whatsappRoutes);

// ─── 9. HEALTH ────────────────────────────────────────────────────────────────
const db = require('./config/firebase');
app.get("/health", async (req, res) => {
  try {
    // Cheap Firestore round-trip so a DB outage doesn't look healthy.
    await db.collection('_health').doc('ping').get();
    return res.status(200).json({ status: "ok", service: "alimentures-api", db: "ok" });
  } catch {
    return res.status(503).json({ status: "degraded", service: "alimentures-api", db: "unreachable" });
  }
});
app.get("/", (req, res) => res.json({ message: "Server Working!!", success: true }));

// ─── 10. ERROR HANDLING (must be last) ────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ─── 11. SERVER + SOCKET.IO ───────────────────────────────────────────────────
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: allowedOrigins, methods: ["GET", "POST"], credentials: true },
});

const { chatSocket } = require("./controllers/chatController");
chatSocket(io); // installs the token-required handshake middleware
app.set('io', io); // lets REST routes (e.g. chat close/reopen) push socket events
require('./lib/realtime').setIo(io); // lets services push events (WhatsApp inbox)
app.set('allowedOrigins', allowedOrigins);

// ─── 12. PROCESS SAFETY NETS ──────────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  log.error('process.unhandled_rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
});
process.on('uncaughtException', (err) => {
  log.error('process.uncaught_exception', { err });
  // An uncaught exception leaves the process in an undefined state — exit and let Render restart.
  shutdown(1);
});

// ─── 13. GRACEFUL SHUTDOWN ────────────────────────────────────────────────────
function shutdown(code = 0) {
  log.info('server.shutdown', { code });
  server.close(() => {
    log.info('server.closed');
    process.exit(code);
  });
  setTimeout(() => {
    log.error('server.force_shutdown');
    process.exit(1);
  }, 10000).unref();
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// ─── 14. SCHEDULED JOBS ───────────────────────────────────────────────────────
// Release stock held by abandoned checkouts. Runs in-process (single instance);
// set INTERNAL_CRON=false if an external scheduler calls the endpoint instead.
function startScheduledJobs() {
  if (process.env.INTERNAL_CRON === 'false') return;
  const { cleanupExpiredReservations } = require('./controllers/orderController');
  const every = Number(process.env.RESERVATION_CLEANUP_INTERVAL_MS) || 5 * 60 * 1000;
  const run = () => cleanupExpiredReservations().catch((err) => log.error('cron.reservation_cleanup_failed', { err }));
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, every).unref();
  log.info('cron.reservation_cleanup_scheduled', { everyMs: every });

  // Re-push paid orders whose automatic Shiprocket push failed (3 attempts, then alert admin).
  const { runShipmentRetry } = require('./controllers/shippingController');
  const retryEvery = Number(process.env.SHIPMENT_RETRY_INTERVAL_MS) || 15 * 60 * 1000;
  const retry = () => runShipmentRetry().catch((err) => log.error('cron.shipment_retry_failed', { err }));
  setTimeout(retry, 60 * 1000).unref();
  setInterval(retry, retryEvery).unref();
  log.info('cron.shipment_retry_scheduled', { everyMs: retryEvery });

  // Courier tracking safety net: keeps customers' order status (email / WhatsApp /
  // in-app) moving even if a Shiprocket webhook is missed.
  const { runTrackingSync } = require('./controllers/shippingController');
  const syncEvery = Number(process.env.TRACKING_SYNC_INTERVAL_MS) || 60 * 60 * 1000;
  const sync = () => runTrackingSync().catch((err) => log.error('cron.tracking_sync_failed', { err }));
  setTimeout(sync, 2 * 60 * 1000).unref();
  setInterval(sync, syncEvery).unref();
  log.info('cron.tracking_sync_scheduled', { everyMs: syncEvery });

  // WhatsApp campaigns: start scheduled ones, resume any interrupted by a restart.
  if (require('./services/waCloudApi').isEnabled()) require('./services/waCampaigns').startScheduler();
}

// Only bind a port when run directly (`node index.js`); stay importable for tests.
if (require.main === module) {
  security.start(); // loads the IP blocklist and keeps it fresh
  server.listen(PORT, () => {
    log.info('server.listening', { port: PORT, env: process.env.NODE_ENV, origins: allowedOrigins });
    startScheduledJobs();
  });
}

module.exports = app;
module.exports.httpServer = server;
