// READ-ONLY WhatsApp reader. It never sends messages.
// 1) On start: saves all contacts to contacts.csv
// 2) Live: appends every incoming/outgoing message to messages.csv
//    and adds unknown numbers to contacts.csv as "unknown / needs review".
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('whatsapp-web.js');

const OUT = path.join(__dirname, '..');
const CONTACTS = path.join(OUT, 'wa_contacts.csv');
const MESSAGES = path.join(OUT, 'wa_messages.csv');

const esc = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
const row = (arr) => arr.map(esc).join(',') + '\n';
// A space inside the number stops Excel showing it as 9.2E+11.
// +919876543210 -> +91 9876543210
const showNumber = (num) => {
  const d = num.slice(1);
  const i = d.length > 10 ? d.length - 10 : 3;
  return `+${d.slice(0, i)} ${d.slice(i)}`;
};

// the leading ﻿ makes Excel read Tamil names and emoji correctly
if (!fs.existsSync(CONTACTS)) fs.writeFileSync(CONTACTS, '﻿' + row(['number', 'saved_name', 'profile_name', 'status']));
if (!fs.existsSync(MESSAGES)) fs.writeFileSync(MESSAGES, '﻿' + row(['time', 'direction', 'number', 'name', 'text']));

const known = new Set();
// load already-known numbers
fs.readFileSync(CONTACTS, 'utf8').split('\n').slice(1).forEach((l) => {
  const m = l.match(/^"([^"]*)"/);
  if (m) known.add(m[1].replace(/\s/g, ''));
});

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.session') }),
  puppeteer: {
    headless: true,
    // use the Chrome already installed on this PC (override with CHROME_PATH)
    executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox'],
  },
});

client.on('qr', (qr) => {
  console.log('Scan this QR: WhatsApp > Linked devices > Link a device');
  qrcode.generate(qr, { small: true });
});

// WhatsApp now hides numbers behind privacy IDs (@lid). Convert any ID to a real
// phone number so one person is never listed twice. Returns null if unresolvable.
const phoneCache = new Map();
async function resolvePhone(id) {
  const serialized = typeof id === 'string' ? id : id?._serialized;
  if (!serialized) return null;
  if (serialized.endsWith('@c.us')) return '+' + serialized.split('@')[0];
  if (!serialized.endsWith('@lid')) return null; // status@broadcast, newsletters, groups...
  if (phoneCache.has(serialized)) return phoneCache.get(serialized);
  let phone = null;
  try {
    const [r] = await client.getContactLidAndPhone([serialized]);
    if (r?.pn) phone = '+' + r.pn.split('@')[0];
  } catch (e) { /* leave null */ }
  phoneCache.set(serialized, phone);
  return phone;
}

client.on('ready', async () => {
  console.log('Connected. Saving contacts...');
  const contacts = await client.getContacts();
  let added = 0, unresolved = 0;
  for (const c of contacts) {
    if (c.isGroup || c.isMe) continue;
    const server = c.id?.server;
    if (server !== 'c.us' && server !== 'lid') continue; // skips status@broadcast etc.
    const num = await resolvePhone(c.id);
    if (!num) { unresolved++; continue; } // no real number -> don't list a fake ID
    if (known.has(num)) continue;
    known.add(num);
    // c.name = name saved in your phone; c.pushname = their own WhatsApp profile name
    fs.appendFileSync(CONTACTS, row([showNumber(num), c.name || '', c.pushname || '', c.isMyContact ? 'saved' : 'unknown']));
    added++;
  }
  if (unresolved) console.log(`Skipped ${unresolved} entries with no resolvable phone number`);
  console.log(`Done: ${added} contacts added -> ${CONTACTS}`);
  console.log('Listening for live messages (Ctrl+C to stop)...');
});

async function logMessage(msg, direction) {
  try {
    if (msg.from.endsWith('@g.us') || msg.to?.endsWith('@g.us')) return; // skip groups
    const otherId = direction === 'in' ? msg.from : msg.to;
    const num = await resolvePhone(otherId);
    if (!num) return; // status updates, channels, unresolvable IDs
    let name = '';
    if (direction === 'in') {
      const c = await msg.getContact();
      name = c.name || c.pushname || '';
      if (!known.has(num)) {
        known.add(num);
        fs.appendFileSync(CONTACTS, row([showNumber(num), c.name || '', c.pushname || '', 'unknown - needs review']));
        console.log('New unknown contact:', num, c.pushname || '');
      }
    }
    fs.appendFileSync(MESSAGES, row([new Date(msg.timestamp * 1000).toISOString(), direction, showNumber(num), name, msg.body]));
  } catch (e) {
    console.error('log error:', e.message);
  }
}

client.on('message', (m) => logMessage(m, 'in'));
client.on('message_create', (m) => { if (m.fromMe) logMessage(m, 'out'); });

client.on('auth_failure', (m) => console.error('Auth failure:', m));
client.on('disconnected', (r) => console.log('Disconnected:', r));

client.initialize();
