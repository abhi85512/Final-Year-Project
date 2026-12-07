// OTP creation + real SMS delivery. No development shortcut: the OTP is never logged or returned to the browser.
// Providers (first one configured wins):
//   2Factor.in (India) -> TWOFACTOR_API_KEY  (optional TWOFACTOR_TEMPLATE)
//   Fast2SMS (India)  -> FAST2SMS_API_KEY
//   Twilio (worldwide) -> TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM
const crypto = require('crypto');
const CC = process.env.DEFAULT_COUNTRY_CODE || '+91';

function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (/^\d{10}$/.test(p)) p = CC + p;
  else if (/^0\d{10}$/.test(p)) p = CC + p.slice(1);
  else if (/^91\d{10}$/.test(p)) p = '+' + p;
  return /^\+[1-9]\d{9,14}$/.test(p) ? p : null;
}
const newCode = () => String(crypto.randomInt(0, 1e6)).padStart(6, '0');
const hash = (phone, code) => crypto.createHmac('sha256', process.env.SESSION_SECRET || 'dev').update(phone + ':' + code).digest('hex');
const twilioOk = () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
const configured = () => !!(process.env.TWOFACTOR_API_KEY || process.env.FAST2SMS_API_KEY || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM));

async function via2factor(phone, code) {
  if (!phone.startsWith('+91')) throw new Error('2Factor sends to Indian (+91) numbers only');
  const key = encodeURIComponent(process.env.TWOFACTOR_API_KEY), tpl = process.env.TWOFACTOR_TEMPLATE;
  const url = `https://2factor.in/API/V1/${key}/SMS/${phone.slice(3)}/${code}` + (tpl ? '/' + encodeURIComponent(tpl) : '');
  const r = await fetch(url);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.Status !== 'Success') throw new Error('2Factor: ' + (d.Details || r.status));
}
async function viaFast2sms(phone, code) {
  if (!phone.startsWith('+91')) throw new Error('Fast2SMS sends to Indian (+91) numbers only');
  const r = await fetch('https://www.fast2sms.com/dev/bulkV2', {
    method: 'POST',
    headers: { authorization: process.env.FAST2SMS_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ route: 'otp', variables_values: code, numbers: phone.slice(3) })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.return !== true) throw new Error('Fast2SMS: ' + (Array.isArray(d.message) ? d.message.join(' ') : d.message || r.status));
}
async function viaTwilio(phone, code) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + process.env.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: phone, From: process.env.TWILIO_FROM, Body: `Community Connect OTP: ${code}. Valid for 5 minutes. Do not share it.` })
  });
  if (!r.ok) throw new Error('Twilio error ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function sendSms(phone, code) {
  if (!configured()) { const e = new Error('SMS provider not configured'); e.code = 'NOT_CONFIGURED'; throw e; }
  const india = phone.startsWith('+91');
  // Indian numbers: 2Factor, then Fast2SMS. Anything else (or no Indian provider set): Twilio.
  if (india && process.env.TWOFACTOR_API_KEY) return via2factor(phone, code);
  if (india && process.env.FAST2SMS_API_KEY) return viaFast2sms(phone, code);
  if (twilioOk()) return viaTwilio(phone, code);
  throw new Error('No SMS provider is configured for this country');
}
module.exports = { normalizePhone, newCode, hash, sendSms, configured };
