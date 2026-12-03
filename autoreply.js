// autoreply.js: two-step auto-reply for inbound WhatsApp messages.
//
// Step 1 - a customer writes in for the first time: send GREETING (asks for
//          business name, area, and a contact number, and shares the profile).
// Step 2 - the customer replies with their data: send CLOSING and, if
//          LEAD_WEBHOOK_URL is set, POST the lead (phone + their message) to
//          your CRM/ERP so sales sees it.
//
// A contact that has completed the flow gets no more automatic replies: a
// human takes over. Reply to a contact yourself from the phone and auto-reply
// pauses for them for HUMAN_PAUSE_HOURS.
//
// State lives in autoreply-state.json so restarts never re-greet anyone.
//
// Config (all in .env, see .env.example):
//   AUTOREPLY_ENABLED=true          master switch, anything else = off
//   AUTOREPLY_SESSIONS=             empty = every session; or "crm-,sales-1"
//   AUTOREPLY_AGENT_NAME=ناردين
//   AUTOREPLY_COMPANY_NAME=Software House Solutions
//   AUTOREPLY_PROFILE_URL=https://www.softwarehouse-sol.com/ar
//   AUTOREPLY_GREET_COOLDOWN_DAYS=90   re-greet a "done" contact after this
//   HUMAN_PAUSE_HOURS=24
//   LEAD_WEBHOOK_URL=               optional: POST {phone, text, at, session}
//   LEAD_NOTIFY_PHONE=              optional: WhatsApp digits that get a copy
//                                     of every lead (e.g. your own number)

const fs = require('fs');
const path = require('path');

const STATE_FILE = process.env.AUTOREPLY_STATE_FILE || path.join(__dirname, 'autoreply-state.json');

const ENABLED = String(process.env.AUTOREPLY_ENABLED || '').toLowerCase() === 'true';
const SESSION_FILTER = String(process.env.AUTOREPLY_SESSIONS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const AGENT_NAME = process.env.AUTOREPLY_AGENT_NAME || 'ناردين';
const COMPANY_NAME = process.env.AUTOREPLY_COMPANY_NAME || 'Software House Solutions';
const PROFILE_URL = process.env.AUTOREPLY_PROFILE_URL || 'https://www.softwarehouse-sol.com/ar';
const GREET_COOLDOWN_MS = Number(process.env.AUTOREPLY_GREET_COOLDOWN_DAYS || 90) * 24 * 60 * 60 * 1000;
const ANSWER_WINDOW_MS = Number(process.env.AUTOREPLY_ANSWER_WINDOW_SECONDS || 15) * 1000;
const HUMAN_PAUSE_MS = Number(process.env.HUMAN_PAUSE_HOURS || 24) * 60 * 60 * 1000;
const BLOCK_WORDS = String(process.env.AUTOREPLY_BLOCK_WORDS || 'بنت الـ,يا ابن,كلب,حقير,قذر,زفت,خول,متناك,شرموط,عرص,وسخ,fuck,shit,bitch')
    .split(',')
    .map((word) => word.trim())
    .filter(Boolean);
const LEAD_WEBHOOK_URL = process.env.LEAD_WEBHOOK_URL || '';
const LEAD_WEBHOOK_TOKEN = process.env.LEAD_WEBHOOK_TOKEN || '';
const LEAD_NOTIFY_PHONE = String(process.env.LEAD_NOTIFY_PHONE || '').replace(/\D/g, '');

const GREETING =
    `أهلاً بحضرتك، مع حضرتك ${AGENT_NAME} من شركة ${COMPANY_NAME}\n` +
    `\n` +
    `يسعدنا تواصلك معانا ❤️\n` +
    `\n` +
    `ممكن أعرف اسم النشاط التجاري (الشركة) والمنطقة الموجود فيها، ورقم تليفون مناسب للتواصل مع حضرتك؟\n` +
    `\n` +
    `هشارك مع حضرتك الـ Company Profile الخاص بالشركة للتعرف على خدماتنا، وفريقنا هيتواصل مع حضرتك لشرح التفاصيل والإجابة عن أي استفسارات.\n` +
    `${PROFILE_URL}\n` +
    `\n` +
    `شكراً لاهتمام حضرتك 🌹`;

const CLOSING =
    `تمام يا فندم، شكراً لحضرتك على التوضيح 🌹\n` +
    `\n` +
    `تم استلام بيانات حضرتك، وهيتم تحويلها لفريق المبيعات المختص للتواصل مع حضرتك في أقرب وقت ومساعدتك في اختيار الحل الأنسب لنشاطك.\n` +
    `\n` +
    `سعداء بتواصلك مع ${COMPANY_NAME}`;

// contactKey -> { stage: 'greeted' | 'done', at, pausedUntil, leadText }
let state = {};
try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch {
    state = {};
}

let saveTimer = null;
function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        const tmp = `${STATE_FILE}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
            fs.renameSync(tmp, STATE_FILE);
        } catch (err) {
            console.warn('[autoreply] could not save state:', err.message);
        }
    }, 250);
}

function isEnabledFor(sessionId) {
    if (!ENABLED) return false;
    if (!SESSION_FILTER.length) return true;
    return SESSION_FILTER.some((prefix) => sessionId === prefix || sessionId.startsWith(prefix));
}

function extractText(message) {
    const m = message || {};
    return (
        m.conversation ||
        (m.extendedTextMessage && m.extendedTextMessage.text) ||
        (m.buttonsResponseMessage && m.buttonsResponseMessage.selectedDisplayText) ||
        (m.listResponseMessage && m.listResponseMessage.title) ||
        (m.templateButtonReplyMessage && m.templateButtonReplyMessage.selectedDisplayText) ||
        ''
    ).trim();
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function isAbusive(text) {
    const flat = text.toLowerCase();
    return BLOCK_WORDS.some((word) => flat.includes(word.toLowerCase()));
}

// We asked for a phone number, so an answer without one is not an answer.
function hasPhone(text) {
    return /(?:\+?20)?1[0-9]{8,9}/.test(text.replace(/[\s\-().٠-٩]/g, (char) => {
        const arabicIndic = char.charCodeAt(0) - 0x0660;
        return arabicIndic >= 0 && arabicIndic <= 9 ? String(arabicIndic) : '';
    }));
}

// When the customer sent it, in milliseconds. Baileys gives seconds, sometimes
// as a protobuf Long.
function sentAtOf(msg, fallback) {
    const stamp = msg.messageTimestamp;
    if (stamp === undefined || stamp === null) return fallback;
    const seconds = typeof stamp === 'object' && typeof stamp.toNumber === 'function' ? stamp.toNumber() : Number(stamp);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallback;
}

// A beat of "typing" before the reply so it does not fire back instantly.
// Sends and paces are what keep an unofficial number alive, so do not shrink
// this to zero.
async function reply(sessionId, sock, jid, text, rememberSent) {
    await sleep(1200 + Math.floor(Math.random() * 1800));
    try {
        await sock.sendPresenceUpdate('composing', jid);
        await sleep(1500 + Math.floor(Math.random() * 1500));
    } catch {
        // presence is cosmetic - never fail a reply over it
    }
    const sent = await sock.sendMessage(jid, { text });
    if (rememberSent) rememberSent(sent);
    try {
        await sock.sendPresenceUpdate('paused', jid);
    } catch { /* ignore */ }
    return sent;
}

async function notifyLead(sessionId, sock, phone, text, rememberSent) {
    const lead = { phone, text, at: new Date().toISOString(), session: sessionId };

    if (LEAD_WEBHOOK_URL) {
        try {
            const res = await fetch(LEAD_WEBHOOK_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(LEAD_WEBHOOK_TOKEN ? { 'X-Lead-Token': LEAD_WEBHOOK_TOKEN } : {}),
                },
                body: JSON.stringify(lead),
            });
            console.log(`[autoreply] lead webhook for ${phone}: HTTP ${res.status}`);
        } catch (err) {
            console.error(`[autoreply] lead webhook failed for ${phone}:`, err.message);
        }
    }

    if (LEAD_NOTIFY_PHONE && sock) {
        const summary =
            `عميل جديد من واتساب (${sessionId})\n` +
            `الرقم: ${phone}\n` +
            `البيانات: ${text}`;
        try {
            const sent = await sock.sendMessage(`${LEAD_NOTIFY_PHONE}@s.whatsapp.net`, { text: summary });
            if (rememberSent) rememberSent(sent);
        } catch (err) {
            console.error(`[autoreply] lead notify failed for ${phone}:`, err.message);
        }
    }
}

// A customer answers in several messages ("اسم الشركة", then "المنطقة", then the
// number). Collect them for ANSWER_WINDOW_MS so the lead carries all of it and
// the closing message fires once, after they have finished typing.
const collecting = new Map(); // contactKey -> { parts, timer }

function collectAnswer(opts) {
    const slot = collecting.get(opts.contactKey) || { parts: [] };
    slot.parts.push(opts.text);
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => {
        collecting.delete(opts.contactKey);
        finishLead({ ...opts, text: slot.parts.join('\n') }).catch((err) =>
            console.error(`[${opts.sessionId}] [autoreply] closing failed:`, err.message || err),
        );
    }, ANSWER_WINDOW_MS);
    collecting.set(opts.contactKey, slot);
}

async function finishLead({ sessionId, sock, jid, who, contactKey, text, rememberSent }) {
    const entry = state[contactKey];
    // A human may have replied while we were collecting; they own the thread now.
    if (!entry || entry.stage !== 'greeted') return;
    if (entry.pausedUntil && entry.pausedUntil > Date.now()) return;

    // Without a phone number this is a question or an insult, not the data we
    // asked for. Stay silent and leave the contact for a human.
    if (!hasPhone(text)) {
        console.log(`[${sessionId}] [autoreply] no phone in the reply from ${who.split('@')[0]} - leaving it to a human`);
        return;
    }

    state[contactKey] = { ...entry, stage: 'done', at: Date.now(), leadText: text };
    saveState();
    const phone = (who || jid).split('@')[0];
    await reply(sessionId, sock, jid, CLOSING, rememberSent);
    console.log(`[${sessionId}] [autoreply] lead collected from ${phone}`);
    await notifyLead(sessionId, sock, phone, text, rememberSent);
}

// opts: { sessionId, sock, upsert, rememberSent, wasSentByGateway }
async function handleUpsert(opts) {
    const { sessionId, sock, upsert, rememberSent, wasSentByGateway } = opts;
    if (!upsert || upsert.type !== 'notify' || !Array.isArray(upsert.messages)) return;

    for (const msg of upsert.messages) {
        try {
            await handleOne(sessionId, sock, msg, rememberSent, wasSentByGateway);
        } catch (err) {
            console.error(`[${sessionId}] [autoreply] message failed:`, err.message || err);
        }
    }
}

async function handleOne(sessionId, sock, msg, rememberSent, wasSentByGateway) {
    const key = msg.key || {};
    const jid = key.remoteJid || '';
    if (!msg.message) return;
    // Groups, status, channels, and our own thread with the customer are out.
    if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;
    if (msg.message.protocolMessage || msg.message.reactionMessage) return;

    // A LID chat (Baileys 7) hides the number; the phone-number JID rides along in remoteJidAlt.
    const who = (jid.endsWith('@lid') && key.remoteJidAlt) || jid;
    const contactKey = `${sessionId}|${who}`;
    const now = Date.now();

    // A message from the linked phone that the gateway did not send means a
    // human replied by hand - step aside for HUMAN_PAUSE_HOURS.
    if (key.fromMe) {
        const entry = state[contactKey];
        if (!wasSentByGateway || !wasSentByGateway(key.id)) {
            if (entry || extractText(msg.message)) {
                state[contactKey] = { ...(entry || { stage: 'done', at: now }), pausedUntil: now + HUMAN_PAUSE_MS };
                saveState();
                console.log(`[${sessionId}] [autoreply] human replied to ${who.split('@')[0]} - pausing ${HUMAN_PAUSE_MS / 3600000}h`);
            }
        }
        return;
    }

    const text = extractText(msg.message);
    if (!text) return; // photos, voice notes, stickers: leave them to a human

    if (isAbusive(text)) {
        console.log(`[${sessionId}] [autoreply] abusive message from ${who.split('@')[0]} - staying silent`);
        return;
    }

    const paused = state[contactKey];
    if (paused && paused.pausedUntil && paused.pausedUntil > now) return;

    // Mark the incoming message as read, quietly.
    try {
        await sock.readMessages([key]);
    } catch { /* ignore */ }

    // Read the state only after that await: two messages arriving together would
    // otherwise both find no entry and both send a greeting.
    const entry = state[contactKey];

    if (!entry || (entry.stage === 'done' && now - entry.at > GREET_COOLDOWN_MS)) {
        state[contactKey] = { stage: 'greeted', at: now, greetedAt: now, firstText: text };
        saveState();
        await reply(sessionId, sock, jid, GREETING, rememberSent);
        console.log(`[${sessionId}] [autoreply] greeted ${who.split('@')[0]}`);
        return;
    }

    if (entry.stage === 'greeted') {
        // Whatever they sent before the greeting reached them belongs to their
        // opening burst, not to their answer.
        if (entry.greetedAt && sentAtOf(msg, now) < entry.greetedAt) return;
        collectAnswer({ sessionId, sock, jid, who, contactKey, text, rememberSent });
        return;
    }

    // stage === 'done' inside the cooldown: the flow is over, a human answers.
}

module.exports = { isEnabledFor, handleUpsert };
