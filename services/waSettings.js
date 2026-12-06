/**
 * waSettings.js — WhatsApp bot settings, edited in Admin → WhatsApp → Bot settings.
 * Stored at waSettings/bot, merged over DEFAULTS, cached briefly.
 */
'use strict';

const db = require('../config/firebase');

const REF = () => db.collection('waSettings').doc('bot');
const CACHE_MS = 30 * 1000;
let cache = { at: 0, data: null };

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const DEFAULTS = Object.freeze({
  botEnabled: true,
  welcomeMessage: 'Vanakkam {name}! 🙏 Welcome to *Alimenture* — millet cookies, A2 ghee, honey and healthy bakes, baked in Chennai with no maida, no white sugar and no preservatives.\n\nHow can I help you today?',
  handoffMessage: "Sure — I've asked our team to join this chat. Someone will reply right here shortly. 🙂",
  awayMessage: "Thanks for your message! Our team is available {hours}, and we'll reply as soon as we're back. Meanwhile, type *menu* for products, order tracking and our catalogue.",
  businessHours: Object.freeze({ enabled: true, days: Object.freeze([1, 2, 3, 4, 5, 6]), start: '10:00', end: '19:00' }),
  faqs: Object.freeze([]),
  humanTimeoutHours: 12,
  catalogueEnabled: true,
});

const LIMITS = { message: 1000, faqQuestion: 200, faqAnswer: 1000, faqCount: 50 };
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const str = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : undefined);

/**
 * Validate a (partial) settings patch from the admin UI.
 * @returns {{ patch: object, errors: string[] }}
 */
function sanitize(input = {}) {
  const patch = {};
  const errors = [];
  if (input.botEnabled !== undefined) {
    if (typeof input.botEnabled !== 'boolean') errors.push('botEnabled must be true or false');
    else patch.botEnabled = input.botEnabled;
  }
  if (input.catalogueEnabled !== undefined) {
    if (typeof input.catalogueEnabled !== 'boolean') errors.push('catalogueEnabled must be true or false');
    else patch.catalogueEnabled = input.catalogueEnabled;
  }
  for (const k of ['welcomeMessage', 'handoffMessage', 'awayMessage']) {
    if (input[k] === undefined) continue;
    const v = str(input[k], LIMITS.message);
    if (!v) errors.push(`${k} can't be empty`);
    else patch[k] = v;
  }
  if (input.humanTimeoutHours !== undefined) {
    const n = Number(input.humanTimeoutHours);
    if (!Number.isInteger(n) || n < 1 || n > 72) errors.push('humanTimeoutHours must be a whole number from 1 to 72');
    else patch.humanTimeoutHours = n;
  }
  if (input.businessHours !== undefined) {
    const b = input.businessHours || {};
    const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : null;
    if (typeof b.enabled !== 'boolean') errors.push('businessHours.enabled must be true or false');
    else if (!days || !days.length) errors.push('Pick at least one business day');
    else if (!TIME_RE.test(b.start || '') || !TIME_RE.test(b.end || '')) errors.push('Business hours must be HH:MM (24-hour)');
    else if (b.start >= b.end) errors.push('Business hours must end after they start');
    else patch.businessHours = { enabled: b.enabled, days, start: b.start, end: b.end };
  }
  if (input.faqs !== undefined) {
    if (!Array.isArray(input.faqs)) errors.push('faqs must be a list');
    else if (input.faqs.length > LIMITS.faqCount) errors.push(`At most ${LIMITS.faqCount} FAQs`);
    else {
      const faqs = [];
      input.faqs.forEach((f, i) => {
        const q = str(f?.question, LIMITS.faqQuestion);
        const a = str(f?.answer, LIMITS.faqAnswer);
        if (!q && !a) return; // blank row — drop it
        if (!q || !a) errors.push(`FAQ ${i + 1} needs both a question and an answer`);
        else faqs.push({ question: q, answer: a });
      });
      patch.faqs = faqs;
    }
  }
  return { patch, errors };
}

async function getSettings() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const snap = await REF().get();
  // eslint-disable-next-line no-unused-vars -- drop fields from the removed AI feature
  const { aiMode, aiInstructions, ...stored } = snap.exists ? snap.data() : {};
  const data = {
    ...DEFAULTS,
    ...stored,
    businessHours: { ...DEFAULTS.businessHours, ...(stored.businessHours || {}) },
    faqs: Array.isArray(stored.faqs) ? stored.faqs : [],
  };
  cache = { at: Date.now(), data };
  return data;
}

async function saveSettings(patch, by) {
  await REF().set({ ...patch, updatedAt: new Date(), updatedBy: by || null }, { merge: true });
  cache = { at: 0, data: null };
  return getSettings();
}

// ─── business hours (India time) ─────────────────────────────────────────────

/** Weekday (0=Sun) and "HH:MM" in Asia/Kolkata for a given instant. */
function istClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { day: DAY_NAMES.indexOf(parts.weekday), time: `${parts.hour}:${parts.minute}` };
}

function isOpenNow(settings, date = new Date()) {
  const b = settings.businessHours || DEFAULTS.businessHours;
  if (!b.enabled) return true;
  const { day, time } = istClock(date);
  return b.days.includes(day) && time >= b.start && time < b.end;
}

const to12h = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 || 12;
  return m ? `${h12}:${String(m).padStart(2, '0')}${suffix}` : `${h12}${suffix}`;
};

/** "Mon–Sat, 10am–7pm IST" style summary for the away message. */
function hoursLabel(settings) {
  const b = settings.businessHours || DEFAULTS.businessHours;
  if (!b.enabled) return 'every day';
  const days = [...b.days].sort();
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  const dayText = days.length === 7 ? 'every day'
    : contiguous && days.length > 2 ? `${DAY_NAMES[days[0]]}–${DAY_NAMES[days[days.length - 1]]}`
      : days.map((d) => DAY_NAMES[d]).join(', ');
  return `${dayText}, ${to12h(b.start)}–${to12h(b.end)} IST`;
}

const _resetCache = () => { cache = { at: 0, data: null }; };

module.exports = { DEFAULTS, sanitize, getSettings, saveSettings, isOpenNow, hoursLabel, istClock, _resetCache };
