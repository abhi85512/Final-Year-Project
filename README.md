# Community Connect 2.2

Bilingual (English / मराठी) local services marketplace for Maharashtra and wider India.
Node.js + Express + SQLite (no separate database server needed).

## Features

| Feature | How it works |
|---|---|
| **GPS location** | "Near me" uses the browser's location; providers are filtered/sorted by real distance (Haversine). Providers save their location with one tap. Public coordinates are rounded to ~100 m. |
| **Google Maps** | Map view shows providers around you. Set `GOOGLE_MAPS_API_KEY` to use Google Maps; with no key it automatically uses OpenStreetMap, so the map always works. |
| **OTP verification** | Every account verifies its mobile number by 6-digit OTP (sent by real SMS; 5 min expiry, 5 attempts, resend cooldown, rate limits). Changing the number needs a new OTP. |
| **Ratings & reviews** | 1–5 stars + comment. A customer can review only after the provider marks a booking **completed**. Editing your review updates it. Admin can remove abusive reviews. |
| **Booking system** | Date, time, address, details. Provider accepts / declines / completes; customer can cancel. Live notifications. Duplicate pending requests are blocked. |
| **Admin dashboard** | Overview stats, verification queue (with ID proof viewer), users (suspend / delete), bookings, reviews (moderate), premium requests. |
| **WhatsApp** | One-tap WhatsApp chat (wa.me link) with a pre-filled message, on provider cards, profiles and bookings. No API account needed. |
| **Real-time chat** | WebSocket chat with typing indicator, read ticks (✓ / ✓✓), unread badge and an inbox so providers can see who wrote to them. |
| **Provider verification** | Layered: OTP-verified unique mobile, optional ID/business-proof upload reviewed by admin (green "Verified" badge), rate limits, suspend/delete tools. ID photos are stored privately (not publicly downloadable). |
| **Provider photo gallery** | Providers upload photos of past work (up to 24, 6 per upload, optional caption) from their account. Photos are shrunk in the browser before upload. Cards show a 3-photo preview and photo count; the profile shows the full gallery with a swipeable full-screen viewer. Providers can delete their photos; admin can remove any photo (Photos tab). |
| **Premium expiry & renewal** | Each approved Premium payment lasts 30 days. Providers get a reminder 7, 3 and 1 day(s) before the end (live notification + banner in their account), and drop back to Free automatically when it ends. They can renew from 7 days before expiry; the new 30 days are added to the time left. Existing Premium providers get a fresh 30 days when upgrading. |
| **Booking alerts (email / SMS)** | When a customer sends a booking request the provider gets a live notification if online, plus an email and/or SMS (in English or Marathi) so they find out even when offline. Providers can switch email and SMS alerts on/off in My Account. Delivery is best-effort and never blocks the booking. Setup: see `.env.example` (Resend or SMTP for email; Fast2SMS DLT, 2Factor or Twilio for SMS). |
| **Forgot password** | "Forgot password?" on the login screen: enter the registered mobile number, receive an OTP by SMS (2Factor / Fast2SMS / Twilio, same setup as sign-up), then enter it with a new password. The OTP is single-use, expires in 5 minutes, allows 5 attempts and is rate-limited; the reply is the same for unknown numbers; all existing logins of that account are signed out after a reset. |
| **Marathi + English** | Full UI, error messages and notifications in both languages; the choice is remembered. |

## Run locally

Requires Node.js 20, 22 or 24 (LTS recommended).

```
npm install
npm start
```

Open http://localhost:3000

Admin: click **Admin** in the footer. Demo password (development only): `ChangeMe-Admin-2026`.

### OTP needs a real SMS provider
There is no test/dev OTP. Set `FAST2SMS_API_KEY` (India) or the `TWILIO_*` variables in `.env` before registering; otherwise the OTP button shows "SMS service is not set up yet". The OTP is never logged or shown on screen.

### Testing GPS
Browsers allow location only on `https://` or `http://localhost`. If you open the site from a phone on your Wi-Fi (`http://192.168.x.x:3000`), location will be blocked: deploy with HTTPS, or use a tunnel such as `ngrok`.

## Configuration (`.env` or environment variables)

| Variable | Purpose |
|---|---|
| `SESSION_SECRET` | Long random string (required in production) |
| `ADMIN_PASSWORD` | Admin password (required in production; admin is disabled if missing) |
| `NODE_ENV=production` | Secure cookies, disables the default admin password |
| `GOOGLE_MAPS_API_KEY` | Optional. Enable **Maps JavaScript API** and restrict the key to your domain in Google Cloud Console |
| `MAPTILER_API_KEY` | Optional free map tiles from MapTiler (used when no Google key is set; better than the default OpenStreetMap servers) |
| `TWOFACTOR_API_KEY`, `TWOFACTOR_TEMPLATE` | Real SMS OTP for Indian (+91) numbers via 2Factor.in (template optional) |
| `FAST2SMS_API_KEY` | Real SMS OTP for Indian (+91) numbers via Fast2SMS (route `otp`) |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | Real SMS OTP worldwide via Twilio |
| `ADMIN_UPI_ID`, `ADMIN_UPI_NAME` | UPI ID that receives Premium payments (required for the Premium payment flow) |
| `MAIL_FROM` + `RESEND_API_KEY` or `SMTP_HOST/PORT/USER/PASS` | Email booking alerts to providers |
| `FAST2SMS_DLT_SENDER`, `FAST2SMS_DLT_TEMPLATE_ID` / `TWOFACTOR_BOOKING_TEMPLATE` / `TWILIO_*` | SMS booking alerts (India SMS needs a DLT-approved template with one variable, e.g. `{#var#}`, filled with customer name and date) |
| `APP_URL` | Site link included in alerts |
| `DEFAULT_COUNTRY_CODE` | Added to 10-digit numbers (default `+91`) |
| `PORT`, `DB_FILE` | Port and SQLite file name |

Put the app behind HTTPS (Nginx/Caddy/Render/Railway). WebSockets must be allowed through your proxy (`Upgrade` headers) for live chat; if they are blocked the app still works, but messages appear after reopening the chat.

## Project layout

```
server.js            API, WebSocket hub, admin, SQLite schema + automatic migrations
lib/otp.js           OTP creation + SMS sending (Fast2SMS / Twilio)
lib/notify.js        Email/SMS booking alerts to providers
lib/i18n.js          Server messages in English + Marathi
lib/sessionStore.js  Persistent sessions in SQLite
public/              index.html, app.js, i18n.js (UI text), style.css
public/uploads/      profile photos
private/docs/        ID proofs (never served publicly)
```

An existing `community-connect.db` from version 2.0 is upgraded automatically on first start. Back up the `.db` file, `public/uploads` and `private/docs` together.

## Adding or fixing Marathi text
Edit `public/i18n.js` (UI) or `lib/i18n.js` (server messages). Keep the same keys in both languages.

## Before a real public launch
This is a solid MVP, not a security-audited service. Still to do:
- Add CSRF tokens, a Content-Security-Policy, and a shared rate-limit store (Redis) if you run more than one server.
- Move to PostgreSQL and cloud image storage for scale; schedule database backups.
- Privacy policy, terms, consent and account deletion for users (required for Indian DPDP Act compliance).
- Premium: still a request + admin-approval flow. Real payments need Razorpay (server-side orders, signature verification, webhooks, expiry, refunds).
- Business/identity verification beyond a document photo (for example a government API) if you need stronger assurance.
- Report/block tools and review moderation workflows.
