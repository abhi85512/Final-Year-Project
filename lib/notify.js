// Email + SMS alerts (used for new-booking notifications to providers, so they hear about requests while offline).
// Email providers (first configured wins):
//   Resend  -> RESEND_API_KEY + MAIL_FROM                (HTTPS API, no extra package)
//   SMTP    -> SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM   (needs the "nodemailer" package, listed in package.json)
// SMS providers (first configured wins for +91 numbers; Twilio for everything else):
//   Fast2SMS DLT route -> FAST2SMS_API_KEY + FAST2SMS_DLT_SENDER + FAST2SMS_DLT_TEMPLATE_ID (template with 1 variable)
//   2Factor transactional -> TWOFACTOR_API_KEY + TWOFACTOR_BOOKING_TEMPLATE (template with 1 variable)
//   Twilio -> TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM
// Everything is best-effort: a failure is logged and never breaks the booking request.
const E = process.env;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeout = ms => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

const emailConfigured = () => !!(E.MAIL_FROM && (E.RESEND_API_KEY || (E.SMTP_HOST && E.SMTP_USER && E.SMTP_PASS)));
const smsConfigured = () => !!((E.FAST2SMS_API_KEY && E.FAST2SMS_DLT_SENDER && E.FAST2SMS_DLT_TEMPLATE_ID) || (E.TWOFACTOR_API_KEY && E.TWOFACTOR_BOOKING_TEMPLATE) || (E.TWILIO_ACCOUNT_SID && E.TWILIO_AUTH_TOKEN && E.TWILIO_FROM));

let transporter;
async function sendEmail(to, subject, text, html) {
  if (!emailConfigured()) return false;
  if (E.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: timeout(15000),
      headers: { Authorization: 'Bearer ' + E.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: E.MAIL_FROM, to: [to], subject, text, html })
    });
    if (!r.ok) throw new Error('Resend ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return true;
  }
  if (!transporter) {
    const nodemailer = require('nodemailer');
    const port = Number(E.SMTP_PORT) || 587;
    transporter = nodemailer.createTransport({ host: E.SMTP_HOST, port, secure: port === 465, auth: { user: E.SMTP_USER, pass: E.SMTP_PASS } });
  }
  await transporter.sendMail({ from: E.MAIL_FROM, to, subject, text, html });
  return true;
}

async function sendSms(phone, text, shortVar) {
  if (!smsConfigured()) return false;
  const india = phone.startsWith('+91');
  if (india && E.FAST2SMS_API_KEY && E.FAST2SMS_DLT_SENDER && E.FAST2SMS_DLT_TEMPLATE_ID) {
    const r = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST', signal: timeout(15000),
      headers: { authorization: E.FAST2SMS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: 'dlt', sender_id: E.FAST2SMS_DLT_SENDER, message: E.FAST2SMS_DLT_TEMPLATE_ID, variables_values: shortVar, numbers: phone.slice(3) })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.return !== true) throw new Error('Fast2SMS: ' + (Array.isArray(d.message) ? d.message.join(' ') : d.message || r.status));
    return true;
  }
  if (india && E.TWOFACTOR_API_KEY && E.TWOFACTOR_BOOKING_TEMPLATE) {
    const r = await fetch(`https://2factor.in/API/V1/${encodeURIComponent(E.TWOFACTOR_API_KEY)}/ADDON_SERVICES/SEND/TSMS`, {
      method: 'POST', signal: timeout(15000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: E.TWOFACTOR_SENDER || 'CCNECT', To: phone.slice(3), TemplateName: E.TWOFACTOR_BOOKING_TEMPLATE, VAR1: shortVar })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.Status !== 'Success') throw new Error('2Factor: ' + (d.Details || r.status));
    return true;
  }
  if (E.TWILIO_ACCOUNT_SID && E.TWILIO_AUTH_TOKEN && E.TWILIO_FROM) {
    const sid = E.TWILIO_ACCOUNT_SID;
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', signal: timeout(15000),
      headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + E.TWILIO_AUTH_TOKEN).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: phone, From: E.TWILIO_FROM, Body: text })
    });
    if (!r.ok) throw new Error('Twilio ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return true;
  }
  return false;
}

// Bilingual booking alert. `provider` is the users row, `b` = { customer, date, time, address, details }.
async function notifyNewBooking(provider, b) {
  const mr = provider.lang === 'mr';
  const when = b.date + (b.time ? ' ' + b.time : '');
  const base = (E.APP_URL || '').replace(/\/$/, '');
  const subject = mr ? `नवीन बुकिंग विनंती: ${b.customer}` : `New booking request from ${b.customer}`;
  const lines = mr
    ? [`नमस्कार ${provider.name},`, `${b.customer} यांनी तुम्हाला बुकिंग विनंती पाठवली आहे.`, `तारीख/वेळ: ${when}`, b.address ? `पत्ता: ${b.address}` : '', b.details ? `तपशील: ${b.details}` : '', '', 'स्वीकारण्यासाठी किंवा नाकारण्यासाठी Community Connect मध्ये लॉगिन करा.' + (base ? ' ' + base : '')]
    : [`Hi ${provider.name},`, `${b.customer} sent you a new booking request.`, `Date/time: ${when}`, b.address ? `Address: ${b.address}` : '', b.details ? `Details: ${b.details}` : '', '', 'Log in to Community Connect to accept or decline.' + (base ? ' ' + base : '')];
  const text = lines.filter((l, i) => l || i > 4).join('\n');
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px">${lines.filter(Boolean).map(l => `<p>${esc(l)}</p>`).join('')}</div>`;
  const sms = mr ? `Community Connect: ${b.customer} कडून नवीन बुकिंग (${when}). स्वीकारण्यासाठी लॉगिन करा.` : `Community Connect: new booking from ${b.customer} (${when}). Log in to accept or decline.`;
  const shortVar = `${b.customer} ${when}`.slice(0, 30);
  const jobs = [];
  if (provider.notify_email && provider.email) jobs.push(sendEmail(provider.email, subject, text, html).catch(e => console.warn('Booking email failed:', e.message)));
  if (provider.notify_sms && provider.phone) jobs.push(sendSms(provider.phone, sms, shortVar).catch(e => console.warn('Booking SMS failed:', e.message)));
  await Promise.all(jobs);
}

module.exports = { emailConfigured, smsConfigured, notifyNewBooking };
