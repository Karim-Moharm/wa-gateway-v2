// node test-autoreply.js
//
// Checks the two things a customer does that used to break the flow: sending
// several messages at once before any greeting, and answering in parts.
// Takes about 20s because the replies keep their real typing delays.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const STATE = path.join(os.tmpdir(), `autoreply-test-${process.pid}.json`);
process.env.AUTOREPLY_ENABLED = 'true';
process.env.AUTOREPLY_SESSIONS = '';
process.env.AUTOREPLY_STATE_FILE = STATE;
process.env.AUTOREPLY_ANSWER_WINDOW_SECONDS = '1';
process.env.LEAD_WEBHOOK_URL = '';
process.env.LEAD_NOTIFY_PHONE = '';

const autoreply = require('./autoreply');

const JID = '201000000000@s.whatsapp.net';
let counter = 0;
const sent = [];

const sock = {
    sendMessage: async (jid, content) => {
        sent.push(content.text);
        return { key: { id: `out${sent.length}`, remoteJid: jid } };
    },
    sendPresenceUpdate: async () => {},
    readMessages: async () => {},
};

function inbound(text, secondsAgo = 0) {
    return {
        key: { remoteJid: JID, fromMe: false, id: `in${++counter}` },
        message: { conversation: text },
        messageTimestamp: Math.floor(Date.now() / 1000) - secondsAgo,
    };
}

function deliver(...messages) {
    return autoreply.handleUpsert({
        sessionId: 'leads',
        sock,
        upsert: { type: 'notify', messages },
        rememberSent: () => {},
        wasSentByGateway: () => false,
    });
}

const greetings = () => sent.filter((t) => t.includes('ناردين')).length;
const closings = () => sent.filter((t) => t.includes('تم استلام')).length;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    assert.strictEqual(autoreply.isEnabledFor('leads'), true, 'should be enabled for every session');

    // Two messages one second apart, both sent before any greeting went out.
    await Promise.all([deliver(inbound('السلام عليكم', 2)), deliver(inbound('عايز اعرف عن البرنامج', 1))]);
    assert.strictEqual(greetings(), 1, `one greeting for a burst, got ${greetings()}`);
    assert.strictEqual(closings(), 0, 'an opening burst must not end the conversation');

    // The real answer, typed as three separate messages.
    await deliver(inbound('شركة النور للأدوية'));
    await deliver(inbound('المنطقة شبرا الخيمة'));
    await deliver(inbound('01012345678'));
    await sleep(Number(process.env.AUTOREPLY_ANSWER_WINDOW_SECONDS) * 1000 + 8000);

    assert.strictEqual(closings(), 1, `one closing after the answer, got ${closings()}`);
    assert.strictEqual(greetings(), 1, 'must not greet twice');

    const lead = Object.values(JSON.parse(fs.readFileSync(STATE, 'utf8')))[0];
    assert.strictEqual(lead.stage, 'done');
    for (const part of ['شركة النور للأدوية', 'المنطقة شبرا الخيمة', '01012345678']) {
        assert.ok(lead.leadText.includes(part), `lead lost "${part}"`);
    }

    // Anything after the flow is a human's job.
    await deliver(inbound('في حد موجود؟'));
    await sleep(2000);
    assert.strictEqual(sent.length, 2, `nothing more should be sent, got ${sent.length}`);

    // An insult gets no greeting at all.
    counter = 0;
    const abusive = inbound('انتوا شركة بنت الـكلب');
    abusive.key.remoteJid = '201999999999@s.whatsapp.net';
    await deliver(abusive);
    await sleep(500);
    assert.strictEqual(sent.length, 2, 'an abusive first message must get no reply');

    // A greeted contact who answers without a phone number gets no closing.
    const asking = (text) => {
        const msg = inbound(text);
        msg.key.remoteJid = '201888888888@s.whatsapp.net';
        return msg;
    };
    await deliver(asking('السلام عليكم'));
    assert.strictEqual(greetings(), 2, 'a normal new contact is greeted');
    await deliver(asking('بكام البرنامج؟'));
    await sleep(Number(process.env.AUTOREPLY_ANSWER_WINDOW_SECONDS) * 1000 + 3000);
    assert.strictEqual(closings(), 1, 'a reply with no phone number must not close the flow');

    // A LID chat (Baileys 7) is tracked by the phone number it carries, not the hidden id.
    const fromLid = inbound('السلام عليكم');
    fromLid.key.remoteJid = '123456789012345@lid';
    fromLid.key.remoteJidAlt = '201777777777@s.whatsapp.net';
    await deliver(fromLid);
    assert.strictEqual(greetings(), 3, 'a LID contact is greeted');
    const keys = Object.keys(JSON.parse(fs.readFileSync(STATE, 'utf8')));
    assert.ok(keys.includes('leads|201777777777@s.whatsapp.net'), `LID contact keyed by phone, got ${keys}`);

    console.log('autoreply: all checks passed');
}

main()
    .catch((err) => {
        console.error('FAILED:', err.message);
        process.exitCode = 1;
    })
    .finally(() => fs.rmSync(STATE, { force: true }));
