// wecanbuildthat.org Worker.
//
// Static files are served straight from the assets (see wrangler.jsonc); only
// /api/* reaches this code. Both routes check Turnstile and email the owner
// through Cloudflare Email Routing:
//   POST /api/contact  the enquiry form on contact.html
//   POST /api/signup   the launch-list signup on coming-soon.html
//
// Configuration
//   vars     MAIL_FROM           sender, an address on wecanbuildthat.org
//   secrets  MAIL_TO             inbox that receives enquiries; must be a
//                                verified Email Routing destination address
//            TURNSTILE_SECRET    secret key of the Turnstile widget
//   binding  MAIL                send_email binding
//
// The repo is public, so the inbox address lives in a secret, not here.

import { EmailMessage } from 'cloudflare:email';

const ALLOWED_ORIGINS = new Set([
  'https://wecanbuildthat.org',
  'https://www.wecanbuildthat.org',
]);
// Hostnames a real Turnstile solve may come from. Under `wrangler dev` on
// localhost the check is skipped, since Cloudflare's test keys report
// "example.com".
const ALLOWED_HOSTS = new Set(['wecanbuildthat.org', 'www.wecanbuildthat.org']);

const PROJECT_TYPES = {
  'web-dev': 'Website or web application',
  'printing-3d': '3D printing or prototyping',
  'network': 'Network infrastructure',
  'full-stack': 'More than one of the above',
  'maintenance': 'Support for something existing',
  'not-sure': 'Not sure yet',
};

const LIMITS = { name: 100, email: 254, phone: 40, message: 5000 };
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (route) return handleForm(request, env, url, route);
    if (url.pathname.startsWith('/api/')) return json({ success: false, message: 'Not found.' }, 404);
    return env.ASSETS.fetch(request);
  },
};

const ROUTES = { '/api/contact': contact, '/api/signup': signup };

// What every form route shares: POST only, same-site origin, readable form
// data, the honeypot, and Turnstile. The route itself validates its fields and
// returns { subject, text, replyTo } for the email, or a Response for an error.
async function handleForm(request, env, url, route) {
  if (request.method !== 'POST') {
    return json({ success: false, message: 'Use POST.' }, 405, { Allow: 'POST' });
  }

  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  const origin = request.headers.get('Origin');
  if (!local && !ALLOWED_ORIGINS.has(origin)) {
    return json({ success: false, message: 'Forbidden.' }, 403);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ success: false, message: 'Could not read the form.' }, 400);
  }
  const get = (k) => String(form.get(k) ?? '').trim();

  // Honeypot: people never see this box, bots tick it. Pretend it worked.
  if (form.get('botcheck')) return json({ success: true });

  const mail = route(get);
  if (mail instanceof Response) return mail;

  const human = await verifyTurnstile(env, get('cf-turnstile-response'),
    request.headers.get('CF-Connecting-IP'), local);
  if (!human) {
    return json({ success: false, message: 'The spam check did not pass. Please try again.' }, 403);
  }

  if (!env.MAIL_TO || !env.MAIL_FROM) {
    console.error('form: MAIL_TO or MAIL_FROM is not configured');
    return json({ success: false, message: 'The form is not set up yet.' }, 500);
  }

  const raw = mime({
    from: `We Can Build That website <${env.MAIL_FROM}>`,
    to: env.MAIL_TO,
    replyTo: mail.replyTo,
    subject: mail.subject,
    text: mail.text,
    domain: env.MAIL_FROM.split('@')[1],
  });

  try {
    await env.MAIL.send(new EmailMessage(env.MAIL_FROM, env.MAIL_TO, raw));
  } catch (err) {
    console.error('form: send failed', err && err.message);
    return json({ success: false, message: 'The message could not be sent.' }, 502);
  }
  return json({ success: true });
}

function signup(get) {
  const email = get('email');
  if (!EMAIL_RE.test(email) || email.length > LIMITS.email) {
    return json({ success: false, message: 'Enter a valid email address.' }, 400);
  }
  return {
    replyTo: email,
    subject: `Launch list signup: ${email}`,
    text: [
      `New launch-list signup from wecanbuildthat.org/coming-soon`,
      ``,
      `Email:   ${email}`,
      ``,
      `They asked for one email when the site goes live.`,
    ].join('\n'),
  };
}

function contact(get) {
  const first = get('first-name');
  const last = get('last-name');
  const email = get('email');
  const phone = get('phone');
  const type = get('project-type');
  const message = get('message');

  if (!first || !last || !email || !message || !PROJECT_TYPES[type]) {
    return json({ success: false, message: 'Please fill in every required field.' }, 400);
  }
  if (!EMAIL_RE.test(email) || email.length > LIMITS.email) {
    return json({ success: false, message: 'That email address does not look right.' }, 400);
  }
  if (first.length > LIMITS.name || last.length > LIMITS.name ||
      phone.length > LIMITS.phone || message.length > LIMITS.message) {
    return json({ success: false, message: 'Something in the form is too long.' }, 400);
  }

  const name = `${first} ${last}`;
  const text = [
    `New project enquiry from wecanbuildthat.org`,
    ``,
    `Name:    ${name}`,
    `Email:   ${email}`,
    `Phone:   ${phone || '(not given)'}`,
    `Needs:   ${PROJECT_TYPES[type]}`,
    ``,
    `About the project:`,
    message,
    ``,
    `—`,
    `Reply to this email to answer ${first} directly.`,
  ].join('\n');

  return {
    replyTo: email,
    subject: `Project enquiry: ${name} (${PROJECT_TYPES[type]})`,
    text,
  };
}

async function verifyTurnstile(env, token, ip, local) {
  if (!token || !env.TURNSTILE_SECRET) return false;
  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',
      { method: 'POST', body });
    const out = await res.json();
    if (!out.success) return false;
    return local || ALLOWED_HOSTS.has(out.hostname);
  } catch {
    return false;
  }
}

// A plain-text UTF-8 message. Every value that reaches a header is either
// validated (replyTo matches EMAIL_RE, so no CR/LF) or RFC 2047-encoded
// (subject), so form input cannot add headers.
function mime({ from, to, replyTo, subject, text, domain }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Reply-To: ${replyTo}`,
    `Subject: =?UTF-8?B?${b64(subject.replace(/[\r\n]+/g, ' '))}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    b64(text.replace(/\r?\n/g, '\r\n')).replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}
