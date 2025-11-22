require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const session = require('express-session');
const path = require('path');
const { events, signups, swaps, users, verifications, volunteers } = require('./db');
const bcrypt = require('bcrypt');
let twilioClient = null;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  try { twilioClient = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN); } catch(e) { twilioClient = null; }
}
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const createCsvWriter = require('csv-writer').createObjectCsvStringifier;
const cron = require('node-cron');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const http = require('http');
const { Server: IOServer } = require('socket.io');
let io = null;
const { generateText, suggestRolesForEvent } = require('./services/aiProviders');
const { aiCalls } = require('./db');
const { signPayload, verifyToken } = require('./services/certSigner');

// Simple in-memory rate limiter per session (windowed)
const aiRateMap = new Map();
function aiRateLimit(req, res, next){
  try {
    const sid = req.sessionID || req.ip;
    const entry = aiRateMap.get(sid) || { count: 0, resetAt: Date.now() + (60*60*1000) };
    if (Date.now() > entry.resetAt) { entry.count = 0; entry.resetAt = Date.now() + (60*60*1000); }
    const limit = parseInt(process.env.AI_RATE_LIMIT || '60', 10); // default 60 calls/hour
    if (entry.count >= limit) return res.status(429).json({ error: 'AI rate limit exceeded' });
    entry.count += 1;
    aiRateMap.set(sid, entry);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
    next();
  } catch (e) { next(); }
}

const app = express();
const PORT = process.env.PORT || 3000;

// Google OAuth2 scaffolding
const { google } = require('googleapis');
const oauth2Client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/google/callback`);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(session({ secret: process.env.SESSION_SECRET || 'devsecret', resave: false, saveUninitialized: true }));

// Nodemailer transporter (Ethereal for testing or real SMTP)
let transporter;
if (process.env.NODE_ENV === 'test' || process.env.DISABLE_TRANSPORTER === 'true') {
  // simple mock transporter for tests to avoid open handles
  transporter = { sendMail: async () => Promise.resolve() };
} else {
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT || 587,
    secure: false,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

function ensureAuth(req, res, next) {
  if (req.session && req.session.isAuth) return next();
  return res.redirect('/organizer/login');
}

// Ensure default admin user if env-provided
(async function ensureDefaultAdmin(){
  try {
    if (process.env.ORG_USERNAME && process.env.ORG_PASSWORD) {
      const existing = await users.findOne({ username: process.env.ORG_USERNAME });
      if (!existing) {
        const hash = await bcrypt.hash(process.env.ORG_PASSWORD, 10);
        await users.insert({ id: uuidv4(), username: process.env.ORG_USERNAME, passwordHash: hash, createdAt: new Date() });
        if (process.env.NODE_ENV !== 'test') console.log('Default organizer user created from env');
      }
    }
  } catch (err) { if (process.env.NODE_ENV !== 'test') console.error('Error ensuring default admin', err); }
})();

app.get('/', async (req, res) => {
  const list = await events.find({}).sort({ date: 1 });
  res.render('index', { events: list });
});

app.get('/event/:id', async (req, res) => {
  const ev = await events.findOne({ id: req.params.id });
  if (!ev) return res.status(404).send('Event not found');
  const currentSignups = await signups.find({ eventId: ev.id });
  // aggregate slots
  const roles = ev.roles.map(r => ({
    key: r.key,
    title: r.title,
    slots: r.slots,
    taken: currentSignups.filter(s => s.roleKey === r.key).length
  }));
  res.render('event', { ev, roles, signups: currentSignups });
});

app.post('/event/:id/signup', async (req, res) => {
  const { name, email, roleKey, phone } = req.body;
  if (!name || !email || !roleKey) return res.status(400).send('Missing fields');
  const ev = await events.findOne({ id: req.params.id });
  if (!ev) return res.status(404).send('Event not found');
  const role = ev.roles.find(r => r.key === roleKey);
  if (!role) return res.status(400).send('Invalid role');
  const current = await signups.find({ eventId: ev.id, roleKey });
  if (current.length >= role.slots) return res.status(400).send('No slots available');

  const token = uuidv4();
  const record = { id: uuidv4(), eventId: ev.id, name, email, phone: phone||null, roleKey, createdAt: new Date(), cancelToken: token, reminded: false };
  await signups.insert(record);
  // generate signup-specific QR (points to kiosk checkin URL with token)
  try {
    const qrcDir = path.join(__dirname, 'public', 'qrcodes');
    if (!fs.existsSync(qrcDir)) fs.mkdirSync(qrcDir, { recursive: true });
    const checkinUrl = `${req.protocol}://${req.get('host')}/kiosk/checkin?token=${token}`;
    const qrData = await QRCode.toDataURL(checkinUrl);
    const base64 = qrData.split(',')[1];
    if (base64) {
      const buf = Buffer.from(base64, 'base64');
      const pngPath = path.join(qrcDir, `signup-${record.id}.png`);
      fs.writeFileSync(pngPath, buf);
      await signups.update({ id: record.id }, { $set: { qrPath: `/qrcodes/signup-${record.id}.png` } });
      record.qrPath = `/qrcodes/signup-${record.id}.png`;
    }
  } catch (e) { console.error('Signup QR write error', e); }

  // send confirmation email
  const cancelUrl = `${req.protocol}://${req.get('host')}/cancel/${token}`;
  const calendarUrl = `${req.protocol}://${req.get('host')}/event/${ev.id}/calendar`;
  const mail = {
    from: process.env.FROM_EMAIL || 'no-reply@example.com',
    to: email,
    subject: `Confirmed: ${ev.title} — ${role.title}`,
    html: `<p>Hi ${name},</p>
      <p>You are confirmed for <strong>${ev.title}</strong> as <strong>${role.title}</strong> on ${new Date(ev.date).toLocaleString()}.</p>
      <p><a href="${cancelUrl}">Cancel your sign-up</a> | <a href="${calendarUrl}">Add to Google Calendar</a></p>`
  };
  // attach signup QR if we generated and persisted one
  try {
    if (record && record.qrPath) {
      const filePath = path.join(__dirname, 'public', record.qrPath.replace(/^\//, ''));
      if (fs.existsSync(filePath)) {
        mail.attachments = mail.attachments || [];
        mail.attachments.push({ filename: `signup-${record.id}.png`, path: filePath });
      }
    }
  } catch (e) { console.error('Attach QR error', e); }
  transporter.sendMail(mail).catch(err => console.error('Mail error', err));

  // optional SMS confirmation
  if (twilioClient && phone) {
    try {
      await twilioClient.messages.create({ body: `Confirmed: ${ev.title} as ${role.title} on ${new Date(ev.date).toLocaleString()}.`, from: process.env.TWILIO_FROM, to: phone });
    } catch(err){ console.error('Twilio send error', err); }
  }

  // compute updated roles/taken and emit
  const currentSignups = await signups.find({ eventId: ev.id });
  const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(s => s.roleKey === r.key).length }));
  if (io) io.emit('signupUpdate', { eventId: ev.id, roles });

  // respond JSON for AJAX clients
  const acceptsJson = req.headers.accept && req.headers.accept.indexOf('application/json') !== -1;
  if (acceptsJson || req.headers['x-requested-with'] === 'XMLHttpRequest') {
    return res.json({ success: true, signup: record, roles });
  }

  res.redirect(`/event/${ev.id}`);
});

  // Mount volunteers routes (separated module)
  const makeVolRouter = require('./routes/volunteers');
  app.use('/', makeVolRouter(ensureAuth));

// Propose a swap: volunteer provides their cancelToken and a target volunteer email
app.post('/event/:id/propose-swap', async (req, res) => {
  const { cancelToken, targetEmail, note } = req.body;
  if (!cancelToken || !targetEmail) return res.status(400).send('Missing fields');
  const from = await signups.findOne({ cancelToken });
  if (!from) return res.status(400).send('Invalid token');
  const ev = await events.findOne({ id: req.params.id });
  if (!ev) return res.status(404).send('Event not found');

  const target = await signups.findOne({ eventId: ev.id, email: targetEmail });
  const swap = { id: uuidv4(), eventId: ev.id, fromSignupId: from.id, targetSignupId: target ? target.id : null, targetEmail, note: note||'', status: 'pending', createdAt: new Date() };
  await swaps.insert(swap);

  const mail = {
    from: process.env.FROM_EMAIL || 'no-reply@example.com',
    to: process.env.FROM_EMAIL || 'organizer@example.com',
    subject: `Swap request for ${ev.title}`,
    text: `Swap requested by ${from.name} (${from.email}) for event ${ev.title}. Target: ${targetEmail}. Accept at ${req.protocol}://${req.get('host')}/organizer/dashboard` + (note ? `\nNote: ${note}` : '')
  };
  transporter.sendMail(mail).catch(() => {});

  res.send('Swap request submitted. Organizer will review.');
});

// Alternative public swap endpoint: volunteer can provide their email to locate their signup
app.post('/event/:id/propose-swap-by-email', async (req, res) => {
  try {
    const { fromEmail, targetEmail, note } = req.body;
    if (!fromEmail || !targetEmail) {
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.status(400).json({ error: 'Missing fields' });
      }
      return res.status(400).send('Missing fields');
    }
    const ev = await events.findOne({ id: req.params.id });
    if (!ev) {
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.status(404).json({ error: 'Event not found' });
      }
      return res.status(404).send('Event not found');
    }
    const from = await signups.findOne({ eventId: ev.id, email: fromEmail });
    if (!from) {
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.status(400).json({ error: 'No signup found for that email' });
      }
      return res.status(400).send('No signup found for that email');
    }
    const target = await signups.findOne({ eventId: ev.id, email: targetEmail });
    const swap = { id: uuidv4(), eventId: ev.id, fromSignupId: from.id, targetSignupId: target ? target.id : null, targetEmail, note: note||'', status: 'pending', createdAt: new Date() };
    await swaps.insert(swap);
    // notify organizer
    const mail = {
      from: process.env.FROM_EMAIL || 'no-reply@example.com',
      to: process.env.FROM_EMAIL || 'organizer@example.com',
      subject: `Swap request for ${ev.title}`,
      text: `Swap requested by ${from.name} (${from.email}) for event ${ev.title}. Target: ${targetEmail}. Review at ${req.protocol}://${req.get('host')}/organizer/dashboard` + (note ? `\nNote: ${note}` : '')
    };
    transporter.sendMail(mail).catch(()=>{});
    
    // Return JSON for AJAX requests
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, message: 'Swap request submitted successfully' });
    }
    res.redirect(`/event/${ev.id}`);
  } catch (e) {
    console.error('Swap error', e);
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(500).json({ error: 'Server error' });
    }
    res.status(500).send('Server error');
  }
});

// Phone verification: send code
app.post('/phone/send-code', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Missing phone' });
  const code = Math.floor(100000 + Math.random()*900000).toString();
  const expiresAt = new Date(Date.now() + 10*60*1000); // 10 minutes
  await verifications.insert({ id: uuidv4(), phone, code, expiresAt });
  if (twilioClient && process.env.TWILIO_FROM) {
    try {
      await twilioClient.messages.create({ body: `Your verification code is ${code}`, from: process.env.TWILIO_FROM, to: phone });
    } catch (e) { console.error('Twilio send error', e); return res.status(500).json({ error: 'SMS send failed' }); }
    return res.json({ success: true });
  }
  // dev fallback: return code in response
  return res.json({ success: true, code });
});

// Phone verification: verify code
app.post('/phone/verify', async (req, res) => {
  const { phone, code } = req.body;
  if (!phone || !code) return res.status(400).json({ error: 'Missing fields' });
  const rec = await verifications.findOne({ phone, code });
  if (!rec) return res.status(400).json({ error: 'Invalid code' });
  if (new Date(rec.expiresAt) < new Date()) return res.status(400).json({ error: 'Code expired' });
  // mark verified by removing codes
  await verifications.remove({ id: rec.id });
  return res.json({ success: true });
});

// Lookup signup by email (AJAX)
app.post('/event/:id/lookup-signup', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email required' });
    const ev = await events.findOne({ id: req.params.id });
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    const signup = await signups.findOne({ eventId: ev.id, email });
    if (!signup) return res.json({ signup: null });
    const currentSignups = await signups.find({ eventId: ev.id });
    const roles = ev.roles.map(r => ({
      key: r.key,
      title: r.title,
      slots: r.slots,
      taken: currentSignups.filter(s => s.roleKey === r.key).length
    }));
    res.json({ signup, roles });
  } catch (e) {
    console.error('Lookup error', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Cancel signup via AJAX (JSON response)
app.post('/event/:id/cancel-signup', async (req, res) => {
  try {
    const { signupId } = req.body;
    if (!signupId) return res.status(400).json({ error: 'Signup ID required' });
    const rec = await signups.findOne({ id: signupId, eventId: req.params.id });
    if (!rec) return res.status(404).json({ error: 'Signup not found' });
    await signups.remove({ id: rec.id });
    // notify organizer
    const mail = {
      from: process.env.FROM_EMAIL || 'no-reply@example.com',
      to: process.env.FROM_EMAIL || 'organizer@example.com',
      subject: `Signup cancelled: ${rec.name}`,
      text: `${rec.name} cancelled for event ${rec.eventId} role ${rec.roleKey}`
    };
    transporter.sendMail(mail).catch(() => {});
    // emit update
    const ev = await events.findOne({ id: rec.eventId });
    let roles = [];
    if (ev) {
      const currentSignups = await signups.find({ eventId: ev.id });
      roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(s => s.roleKey === r.key).length }));
      if (io) io.emit('signupUpdate', { eventId: ev.id, roles });
    }
    res.json({ success: true, message: 'Signup cancelled successfully', roles });
  } catch (e) {
    console.error('Cancel error', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Legacy cancel endpoint (for email links)
app.get('/cancel/:token', async (req, res) => {
  const token = req.params.token;
  const rec = await signups.findOne({ cancelToken: token });
  if (!rec) return res.send('Invalid or already cancelled token');
  await signups.remove({ id: rec.id });
  // notify organizer
  const mail = {
    from: process.env.FROM_EMAIL || 'no-reply@example.com',
    to: process.env.FROM_EMAIL || 'organizer@example.com',
    subject: `Signup cancelled: ${rec.name}`,
    text: `${rec.name} cancelled for event ${rec.eventId} role ${rec.roleKey}`
  };
  transporter.sendMail(mail).catch(() => {});
  // emit update
  try {
    const ev = await events.findOne({ id: rec.eventId });
    if (ev) {
      const currentSignups = await signups.find({ eventId: ev.id });
      const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(s => s.roleKey === r.key).length }));
      if (io) io.emit('signupUpdate', { eventId: ev.id, roles });
    }
  } catch (e) {}

  res.send('Your sign-up has been cancelled. Thank you.');
});

// Organizer routes
app.get('/organizer/login', (req, res) => res.render('login', { error: null }));
app.post('/organizer/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const u = await users.findOne({ username });
    if (u && await bcrypt.compare(password, u.passwordHash)) {
      req.session.isAuth = true;
      return res.redirect('/organizer/dashboard');
    }
  } catch (err) { console.error('Login error', err); }
  return res.render('login', { error: 'Invalid credentials' });
});

// Registration (allowed only if no users exist or ALLOW_REGISTRATION=true)
app.get('/organizer/register', async (req, res) => {
  try {
    const anyUser = await users.count({});
    const allowed = (process.env.ALLOW_REGISTRATION === 'true') || anyUser === 0;
    if (!allowed) return res.render('register', { error: 'Registration disabled by administrator', registrationEnabled: false });
    return res.render('register', { error: null, registrationEnabled: true });
  } catch (e) {
    console.error('Register page error', e);
    return res.render('register', { error: 'Server error', registrationEnabled: false });
  }
});

app.post('/organizer/register', async (req, res) => {
  try {
    const can = (process.env.ALLOW_REGISTRATION === 'true');
    const anyUser = await users.count({});
    if (!can && anyUser > 0) return res.render('register', { error: 'Registration disabled by administrator', registrationEnabled: false });
    const { username, password } = req.body;
    if (!username || !password) return res.render('register', { error: 'Missing fields', registrationEnabled: true });
    const existing = await users.findOne({ username });
    if (existing) return res.render('register', { error: 'User exists', registrationEnabled: true });
    const hash = await bcrypt.hash(password, 10);
    await users.insert({ id: uuidv4(), username, passwordHash: hash, createdAt: new Date() });
    return res.redirect('/organizer/login');
  } catch (err) { console.error(err); return res.render('register', { error: 'Unable to register', registrationEnabled: false }); }
});

app.get('/organizer/logout', (req, res) => { req.session.destroy(() => res.redirect('/')); });

app.get('/organizer/dashboard', ensureAuth, async (req, res) => {
  // Calculate statistics for dashboard widgets
  const allEvents = await events.find({});
  const allSignups = await signups.find({});
  const allVolunteers = await volunteers.find({});
  
  // Count unique students (by email from signups)
  const uniqueStudentEmails = new Set(allSignups.map(s => s.email));
  const totalStudents = uniqueStudentEmails.size;
  
  // Count total events
  const totalEvents = allEvents.length;
  
  // Count total signups/bookings
  const totalBookings = allSignups.length;
  
  // Count confirmed bookings (attended = true)
  const confirmedBookings = allSignups.filter(s => s.attended === true).length;
  
  // Count cancelled bookings (signups that were removed - we can't track this directly, so we'll use a different metric)
  // For now, we'll count signups that are not attended and are for past events
  const now = new Date();
  const pastEvents = allEvents.filter(ev => {
    const evDate = ev.date && ev.date.$$date ? new Date(ev.date.$$date) : new Date(ev.date);
    return evDate < now;
  });
  const pastEventIds = new Set(pastEvents.map(ev => ev.id));
  const cancelledBookings = allSignups.filter(s => 
    !s.attended && pastEventIds.has(s.eventId)
  ).length;
  
  // Count new bookings (recent signups, e.g., last 7 days)
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const newBookings = allSignups.filter(s => {
    const createdDate = s.createdAt && s.createdAt.$$date ? new Date(s.createdAt.$$date) : new Date(s.createdAt);
    return createdDate >= sevenDaysAgo;
  }).length;
  
  // Count total volunteers
  const totalVolunteers = allVolunteers.length;
  
  // Count active volunteers
  const activeVolunteers = allVolunteers.filter(v => v.status === 'active').length;
  
  // Count pending volunteers
  const pendingVolunteers = allVolunteers.filter(v => v.status === 'pending').length;
  
  // Gather signups per event for detailed view
  const data = await Promise.all(allEvents.map(async ev => {
    const s = await signups.find({ eventId: ev.id });
    const totalSlots = ev.roles.reduce((acc, r) => acc + (r.slots||0), 0);
    const coverage = Math.round((s.length/totalSlots)*100||0);
    return { ev, signups: s, coverage };
  }));
  const swapRequests = await swaps.find({}).sort({ createdAt: -1 });
  
  // Pass statistics to dashboard
  const stats = {
    totalEvents,
    totalStudents,
    totalBookings,
    newBookings,
    confirmedBookings,
    cancelledBookings,
    totalVolunteers,
    activeVolunteers,
    pendingVolunteers
  };
  
  res.render('dashboard', { data, swapRequests, stats });
});

app.get('/organizer/create', ensureAuth, (req, res) => res.render('create_event', { error: null }));
app.post('/organizer/create', ensureAuth, async (req, res) => {
  try {
    const { title, date, description, durationHours } = req.body;
    // roles posted as arrays
    const roles = [];
    if (req.body.roleTitle && req.body.roleSlots) {
      const titles = Array.isArray(req.body.roleTitle) ? req.body.roleTitle : [req.body.roleTitle];
      const slotsArr = Array.isArray(req.body.roleSlots) ? req.body.roleSlots : [req.body.roleSlots];
      for (let i=0;i<titles.length;i++) {
        roles.push({ key: `r${i}_${Date.now()}`, title: titles[i], slots: parseInt(slotsArr[i])||1 });
      }
    }
    const id = uuidv4();
    // Get event count to assign QR number (Event 1 -> QR1, Event 2 -> QR2, etc.)
    const eventCount = await events.count({});
    const qrNumber = eventCount + 1;
    const ev = { id, title, date: new Date(date), description, roles, createdAt: new Date(), durationHours: parseFloat(durationHours)||3, qrNumber };
    // optional kiosk PIN
    if (req.body.kioskPin && String(req.body.kioskPin).trim().length) ev.kioskPin = String(req.body.kioskPin).trim();
    // generate QR code data URL pointing to event page with proper numbering
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const url = `${baseUrl}/event/${id}`;
    ev.qr = await QRCode.toDataURL(url);
    // try to persist a PNG for scanner-friendly usage under public/qrcodes with QR number
    try {
      const qrcDir = path.join(__dirname, 'public', 'qrcodes');
      if (!fs.existsSync(qrcDir)) fs.mkdirSync(qrcDir, { recursive: true });
      const base64 = ev.qr.split(',')[1];
      if (base64) {
        const buf = Buffer.from(base64, 'base64');
        // Save with both ID and QR number for easy identification
        const pngPath = path.join(qrcDir, `QR${qrNumber}_${id}.png`);
        fs.writeFileSync(pngPath, buf);
        ev.qrPath = `/qrcodes/QR${qrNumber}_${id}.png`;
        ev.qrCode = `QR${qrNumber}`; // Store QR code identifier
      }
    } catch (e) { console.error('QR write error', e); }
    await events.insert(ev);
    if (io) io.emit('eventCreated', { id: ev.id, title: ev.title, date: ev.date, description: ev.description, qr: ev.qrPath || ev.qr });
    res.redirect('/organizer/dashboard');
  } catch (err) {
    console.error(err);
    res.render('create_event', { error: 'Unable to create event' });
  }
});

// Mount AI routes (separated module)
const makeAiRouter = require('./routes/ai');
app.use('/ai', ensureAuth, makeAiRouter());

// Attendance marking: toggle attended and assign hours based on event duration
app.post('/organizer/attendance/:signupId', ensureAuth, async (req, res) => {
  const sid = req.params.signupId;
  const s = await signups.findOne({ id: sid });
  if (!s) return res.status(404).send('Signup not found');
  const ev = await events.findOne({ id: s.eventId });
  const attended = !!req.body.attended;
  const hours = attended ? (ev.durationHours || 0) : 0;
  await signups.update({ id: sid }, { $set: { attended, hours } });
  // emit update for UI
  try {
    const currentSignups = await signups.find({ eventId: s.eventId });
    const ev = await events.findOne({ id: s.eventId });
    const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(x => x.roleKey === r.key).length }));
    if (io) io.emit('signupUpdate', { eventId: s.eventId, roles });
  } catch (e) {}
  res.redirect('/organizer/dashboard');
});

// Kiosk endpoints for scanner-based check-in
app.get('/kiosk/:eventId', async (req, res) => {
  const ev = await events.findOne({ id: req.params.eventId });
  const kioskProtected = !!(ev && ev.kioskPin);
  // do not expose the actual PIN to the view
  if (ev && ev.kioskPin) delete ev.kioskPin;
  res.render('kiosk', { ev, kioskProtected });
});

app.post('/kiosk/verify/:eventId', async (req, res) => {
  const { pin } = req.body || {};
  const ev = await events.findOne({ id: req.params.eventId });
  if (!ev) return res.status(404).send('Event not found');
  if (!ev.kioskPin) return res.status(400).send('No PIN set for this kiosk');
  if (String(pin) === String(ev.kioskPin)) return res.json({ ok: true });
  return res.status(403).send('Invalid PIN');
});

app.post('/kiosk/checkin', async (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.status(400).send('Missing token');
  // token may be a cancelToken (signup cancel token), signup id, or email
  let s = await signups.findOne({ cancelToken: token }) || await signups.findOne({ id: token });
  if (!s && token.indexOf('@') !== -1) {
    // try email; if multiple signups, pick most recent for upcoming events
    const byEmail = await signups.find({ email: token });
    if (byEmail && byEmail.length) s = byEmail.sort((a,b)=> new Date(b.createdAt)-new Date(a.createdAt))[0];
  }
  if (!s) return res.status(404).send('Signup not found');
  const ev = await events.findOne({ id: s.eventId });
  if (!ev) return res.status(404).send('Event not found');
  await signups.update({ id: s.id }, { $set: { attended: true, hours: ev.durationHours || 0 } });
  // emit update
  try {
    const currentSignups = await signups.find({ eventId: s.eventId });
    const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(x => x.roleKey === r.key).length }));
    if (io) io.emit('signupUpdate', { eventId: s.eventId, roles });
  } catch(e) {}
  return res.send('Checked in: ' + s.name);
});

// Allow QR links (which are GET URLs) to perform check-in when scanned on a phone/browser.
app.get('/kiosk/checkin', async (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(400).send('Missing token');
  // token may be a cancelToken (signup cancel token), signup id, or email
  let s = await signups.findOne({ cancelToken: token }) || await signups.findOne({ id: token });
  if (!s && token.indexOf('@') !== -1) {
    const byEmail = await signups.find({ email: token });
    if (byEmail && byEmail.length) s = byEmail.sort((a,b)=> new Date(b.createdAt)-new Date(a.createdAt))[0];
  }
  if (!s) return res.status(404).send('Signup not found');
  const ev = await events.findOne({ id: s.eventId });
  if (!ev) return res.status(404).send('Event not found');
  await signups.update({ id: s.id }, { $set: { attended: true, hours: ev.durationHours || 0 } });
  // emit update
  try {
    const currentSignups = await signups.find({ eventId: s.eventId });
    const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(x => x.roleKey === r.key).length }));
    if (io) io.emit('signupUpdate', { eventId: s.eventId, roles });
  } catch(e) {}
  // simple HTML response for mobile scanners
  return res.send(`<h3>Checked in: ${s.name}</h3><p>Event: ${ev.title}</p>`);
});

// Google OAuth: start auth flow (organizer must be logged in)
app.get('/auth/google', ensureAuth, (req, res) => {
  const scopes = ['https://www.googleapis.com/auth/calendar.events'];
  const url = oauth2Client.generateAuthUrl({ access_type: 'offline', scope: scopes });
  res.redirect(url);
});

// Google OAuth callback: exchange code and store tokens on user record
app.get('/auth/google/callback', ensureAuth, async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).send('No code');
  try {
    const { tokens } = await oauth2Client.getToken(code);
    // store tokens for the logged-in user (we don't have username in session, so store on the first user)
    const u = await users.findOne({});
    if (!u) return res.status(400).send('No user to store tokens for');
    await users.update({ id: u.id }, { $set: { googleTokens: tokens } });
    res.send('Google OAuth successful. Tokens stored.');
  } catch (e) { console.error('Google OAuth error', e); res.status(500).send('OAuth error'); }
});

// Organizer acts on swap requests
app.post('/organizer/swap/:swapId/accept', ensureAuth, async (req, res) => {
  const swapId = req.params.swapId;
  const sw = await swaps.findOne({ id: swapId });
  if (!sw) return res.status(404).send('Swap not found');
  if (sw.status !== 'pending') return res.redirect('/organizer/dashboard');
  if (sw.targetSignupId) {
    const a = await signups.findOne({ id: sw.fromSignupId });
    const b = await signups.findOne({ id: sw.targetSignupId });
    if (a && b) {
      // swap roleKey
      const aRole = a.roleKey;
      const bRole = b.roleKey;
      await signups.update({ id: a.id }, { $set: { roleKey: bRole } });
      await signups.update({ id: b.id }, { $set: { roleKey: aRole } });
      await swaps.update({ id: swapId }, { $set: { status: 'accepted', decidedAt: new Date() } });
      // notify parties
      const ev = await events.findOne({ id: sw.eventId });
      const mailA = { from: process.env.FROM_EMAIL || 'no-reply@example.com', to: a.email, subject: `Swap accepted for ${ev.title}`, text: `Your swap has been accepted.` };
      const mailB = { from: process.env.FROM_EMAIL || 'no-reply@example.com', to: b.email, subject: `Swap accepted for ${ev.title}`, text: `Your swap has been accepted.` };
      transporter.sendMail(mailA).catch(()=>{});
      transporter.sendMail(mailB).catch(()=>{});
      // emit signupUpdate
      try {
        const currentSignups = await signups.find({ eventId: sw.eventId });
        const ev = await events.findOne({ id: sw.eventId });
        const roles = ev.roles.map(r => ({ key: r.key, title: r.title, slots: r.slots, taken: currentSignups.filter(x => x.roleKey === r.key).length }));
        if (io) io.emit('signupUpdate', { eventId: ev.id, roles });
      } catch(e) {}
    }
  } else {
    await swaps.update({ id: swapId }, { $set: { status: 'needs_manual', decidedAt: new Date() } });
  }
  res.redirect('/organizer/dashboard');
});

app.post('/organizer/swap/:swapId/reject', ensureAuth, async (req, res) => {
  const swapId = req.params.swapId;
  const sw = await swaps.findOne({ id: swapId });
  if (!sw) return res.status(404).send('Swap not found');
  await swaps.update({ id: swapId }, { $set: { status: 'rejected', decidedAt: new Date() } });
  // notify requester
  const from = await signups.findOne({ id: sw.fromSignupId });
  if (from) transporter.sendMail({ from: process.env.FROM_EMAIL || 'no-reply@example.com', to: from.email, subject: 'Swap request rejected', text: 'Your swap request was rejected by the organizer.' }).catch(()=>{});
  res.redirect('/organizer/dashboard');
});

// Analytics
app.get('/organizer/analytics', ensureAuth, async (req, res) => {
  // per-volunteer summary and per-event coverage/no-show stats
  const allSignups = await signups.find({});
  const stats = {};
  for (const s of allSignups) {
    const ev = await events.findOne({ id: s.eventId });
    if (!stats[s.email]) stats[s.email] = { name: s.name, email: s.email, signedUp: 0, attended: 0, noShows: 0, hours: 0 };
    stats[s.email].signedUp += 1;
    if (s.attended) {
      stats[s.email].attended += 1;
      stats[s.email].hours += (s.hours || (ev && ev.durationHours) || 0);
    } else {
      stats[s.email].noShows += 1;
    }
  }
  const rows = Object.values(stats);

  // per-event stats with enhanced metrics
  const allEvents = await events.find({}).sort({ date: 1 });
  const eventsStats = [];
  for (const ev of allEvents) {
    const s = await signups.find({ eventId: ev.id });
    const totalSlots = (ev.roles || []).reduce((acc, r) => acc + (r.slots||0), 0);
    const filled = s.length;
    const attended = s.filter(x => x.attended).length;
    const noShows = s.filter(x => !x.attended && (ev.date && (new Date(ev.date) < new Date()))).length;
    const coverage = totalSlots > 0 ? Math.round((filled/totalSlots)*100) : 0;
    const attendanceRate = filled > 0 ? Math.round((attended/filled)*100) : 0;
    const totalHours = s.filter(x => x.attended).reduce((acc, signup) => acc + (signup.hours || ev.durationHours || 0), 0);
    eventsStats.push({ 
      id: ev.id, 
      title: ev.title, 
      date: ev.date, 
      totalSlots, 
      filled, 
      attended, 
      noShows, 
      coverage, 
      attendanceRate,
      totalHours,
      qrCode: ev.qrCode || `QR${ev.qrNumber || 'N/A'}`
    });
  }
  
  // Calculate overall statistics
  const totalStudents = new Set(allSignups.map(s => s.email)).size;
  const totalHoursVolunteered = allSignups.filter(s => s.attended).reduce((acc, s) => {
    const ev = allEvents.find(e => e.id === s.eventId);
    return acc + (s.hours || (ev && ev.durationHours) || 0);
  }, 0);
  const overallCoverage = allEvents.reduce((acc, ev) => {
    const totalSlots = (ev.roles || []).reduce((a, r) => a + (r.slots||0), 0);
    const filled = allSignups.filter(s => s.eventId === ev.id).length;
    return { total: acc.total + totalSlots, filled: acc.filled + filled };
  }, { total: 0, filled: 0 });
  const overallCoveragePercent = overallCoverage.total > 0 ? Math.round((overallCoverage.filled / overallCoverage.total) * 100) : 0;
  
  res.render('analytics', { 
    rows, 
    eventsStats,
    summary: {
      totalStudents,
      totalHoursVolunteered,
      overallCoverage: overallCoveragePercent,
      totalEvents: allEvents.length,
      totalSignups: allSignups.length
    }
  });
});

// Push an event to the organizer's Google Calendar using stored tokens
app.post('/organizer/calendar/push/:eventId', ensureAuth, async (req, res) => {
  try {
    const ev = await events.findOne({ id: req.params.eventId });
    if (!ev) return res.status(404).send('Event not found');
    const u = await users.findOne({});
    
    // If no Google tokens, redirect to Google Calendar link instead
    if (!u || !u.googleTokens) {
      const evDate = ev.date && ev.date.$$date ? new Date(ev.date.$$date) : new Date(ev.date);
      const start = evDate;
      const end = new Date(start.getTime() + ((ev.durationHours||1) * 60 * 60 * 1000));
      const startStr = start.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
      const endStr = end.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
      const details = encodeURIComponent(ev.description || '');
      const location = encodeURIComponent('');
      const calendarUrl = `https://www.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(ev.title)}&dates=${startStr}/${endStr}&details=${details}&location=${location}`;
      return res.redirect(calendarUrl);
    }
    
    oauth2Client.setCredentials(u.googleTokens);
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const evDate = ev.date && ev.date.$$date ? new Date(ev.date.$$date) : new Date(ev.date);
    const start = evDate;
    const end = new Date(start.getTime() + ((ev.durationHours||1) * 60 * 60 * 1000));
    const eventResource = {
      summary: ev.title,
      description: ev.description || '',
      start: { dateTime: start.toISOString() },
      end: { dateTime: end.toISOString() }
    };
    const inserted = await calendar.events.insert({ calendarId: 'primary', resource: eventResource });
    // store calendarEventId on event for future reference
    await events.update({ id: ev.id }, { $set: { calendarEventId: inserted.data.id } });
    res.send('Event pushed to Google Calendar successfully!');
  } catch (e) {
    console.error('Calendar push error', e);
    // Fallback to Google Calendar link
    try {
      const ev = await events.findOne({ id: req.params.eventId });
      if (ev) {
        const start = ev.date && ev.date.$$date ? new Date(ev.date.$$date) : new Date(ev.date);
        const end = new Date(start.getTime() + ((ev.durationHours||1) * 60 * 60 * 1000));
        const startStr = start.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
        const endStr = end.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
        const details = encodeURIComponent(ev.description || '');
        const calendarUrl = `https://www.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(ev.title)}&dates=${startStr}/${endStr}&details=${details}`;
        return res.redirect(calendarUrl);
      }
    } catch (err) {}
    res.status(500).send('Unable to push to calendar. Please use the Google Calendar link on the event page.');
  }
});

// Bulk-generate certificate PDFs for all attendees of an event
app.post('/organizer/certs/generate/:eventId', ensureAuth, async (req, res) => {
  try {
    const ev = await events.findOne({ id: req.params.eventId });
    if (!ev) return res.status(404).send('Event not found');
    // Only generate certificates for attendees (those marked as attended)
    const attendees = await signups.find({ eventId: ev.id, attended: true });
    if (!attendees || attendees.length === 0) return res.send('No attendees with confirmed attendance to generate certificates for.');
    // require puppeteer
    let puppeteer;
    try { puppeteer = require('puppeteer'); } catch (e) { puppeteer = null; }
    if (!puppeteer) return res.status(500).send('Puppeteer not installed. Run: npm install puppeteer');
    const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    for (const s of attendees) {
      // render certificate HTML
      // create verification token and URL for this certificate
      const issuedAt = Date.now();
      const token = signPayload({ signupId: s.id, eventId: ev.id, name: s.name, issuedAt });
      const verifyUrl = `${req.protocol}://${req.get('host')}/verify/${token}`;
      const html = await new Promise((resolve, reject) => req.app.render('certificate', { s, ev, verifyUrl }, (err, out) => err ? reject(err) : resolve(out)));
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
      await page.close();
      // save file
      try {
        const certDir = path.join(__dirname, 'public', 'certs');
        if (!fs.existsSync(certDir)) fs.mkdirSync(certDir, { recursive: true });
        const outPath = path.join(certDir, `${s.id}.pdf`);
        fs.writeFileSync(outPath, pdfBuffer);
      } catch (e) { console.error('Cert write error', e); }
    }
    await browser.close();
    res.send('Certificates generated for ' + attendees.length + ' attendees.');
  } catch (e) { console.error('Bulk cert error', e); res.status(500).send('Failed to generate certificates'); }
});

// Generate a single sample certificate for an event (either first attended signup or a sample placeholder)
app.get('/organizer/certs/sample/:eventId', ensureAuth, async (req, res) => {
  try {
    const ev = await events.findOne({ id: req.params.eventId });
    if (!ev) return res.status(404).send('Event not found');
    // Prefer an attended signup, then any signup; otherwise create a sample stub
    let s = (await signups.find({ eventId: ev.id, attended: true }))[0] || (await signups.find({ eventId: ev.id }))[0];
    let isSample = false;
    if (!s) {
      isSample = true;
      s = { id: 'sample', name: 'Sample Volunteer', email: 'sample@example.com', roleKey: (ev.roles && ev.roles[0] && ev.roles[0].key) || 'sample-role' };
    }

    // Render certificate HTML using the view
    const html = await new Promise((resolve, reject) => req.app.render('certificate', { s, ev }, (err, out) => err ? reject(err) : resolve(out)));

    // Try to produce a PDF with Puppeteer, else return HTML
    let puppeteer;
    try { puppeteer = require('puppeteer'); } catch (e) { puppeteer = null; }
    if (!puppeteer) {
      res.setHeader('Content-Type', 'text/html');
      return res.send(html + (isSample ? '<p><em>Note: this is a sample certificate (no real signup exists).</em></p>' : ''));
    }
    const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
    await page.close();
    await browser.close();

    res.setHeader('Content-Type', 'application/pdf');
    const fname = `${ev.title.replace(/\s+/g,'_')}_sample_certificate.pdf`;
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    return res.send(pdfBuffer);
  } catch (e) {
    console.error('Sample cert error', e);
    return res.status(500).send('Failed to generate sample certificate');
  }
});

// Download all generated certificates for an event as a ZIP file
app.get('/organizer/certs/zip/:eventId', ensureAuth, async (req, res) => {
  try {
    const archiver = require('archiver');
    const ev = await events.findOne({ id: req.params.eventId });
    if (!ev) return res.status(404).send('Event not found');
    // Only include attendees who actually attended
    const attendees = await signups.find({ eventId: ev.id, attended: true });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${ev.title.replace(/\s+/g,'_')}_certificates.zip"`);
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', err => { throw err; });
    archive.pipe(res);
    const certDir = path.join(__dirname, 'public', 'certs');
    let added = 0;
    for (const s of attendees) {
      const p = path.join(certDir, `${s.id}.pdf`);
      if (fs.existsSync(p)) {
        const name = `${s.name.replace(/[^a-z0-9_.-]/ig,'_')}_${s.id}.pdf`;
        archive.file(p, { name });
        added++;
      }
    }
    if (added === 0) {
      // if none available, create a small notice file
      archive.append('No certificates available. Generate PDFs first.', { name: 'README.txt' });
    }
    await archive.finalize();
  } catch (e) { console.error('ZIP error', e); res.status(500).send('Failed to create ZIP'); }
});

app.get('/organizer/export/:eventId', ensureAuth, async (req, res) => {
  const ev = await events.findOne({ id: req.params.eventId });
  if (!ev) return res.status(404).send('Event not found');
  const s = await signups.find({ eventId: ev.id });
  const csvStringifier = createCsvWriter({
    header: [
      {id:'name', title:'Name'},
      {id:'email', title:'Email'},
      {id:'roleKey', title:'RoleKey'},
      {id:'createdAt', title:'SignedUpAt'}
    ]
  });
  const header = csvStringifier.getHeaderString();
  const records = s.map(r=>({ name: r.name, email: r.email, roleKey: r.roleKey, createdAt: r.createdAt }));
  const csv = header + csvStringifier.stringifyRecords(records);
  res.setHeader('Content-Disposition', `attachment; filename="${ev.title.replace(/\s+/g,'_')}_signups.csv"`);
  res.setHeader('Content-Type', 'text/csv');
  res.send(csv);
});

app.get('/event/:id/calendar', async (req, res) => {
  const ev = await events.findOne({ id: req.params.id });
  if (!ev) return res.status(404).send('Event not found');
  const start = new Date(ev.date).toISOString().replace(/-|:|\.\d+/g, '');
  // simple Google Calendar event link
  const details = encodeURIComponent(ev.description || '');
  const url = `https://www.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(ev.title)}&dates=${start}/${start}&details=${details}`;
  res.redirect(url);
});

// Basic certificate view
app.get('/certificate/:signupId', async (req, res) => {
  const s = await signups.findOne({ id: req.params.signupId });
  if (!s) return res.status(404).send('Not found');
  const ev = await events.findOne({ id: s.eventId });
  // generate a verification token for this single certificate view
  const issuedAt = Date.now();
  const token = signPayload({ signupId: s.id, eventId: ev.id, name: s.name, issuedAt });
  const verifyUrl = `${req.protocol}://${req.get('host')}/verify/${token}`;
  res.render('certificate', { s, ev, verifyUrl });
});

// Verification endpoint for signed certificates
app.get('/verify/:token', async (req, res) => {
  try {
    const token = req.params.token;
    const v = verifyToken(token);
    if (!v.ok) return res.status(400).send('Invalid or tampered token');
    const p = v.payload;
    // attempt to look up the signup and event for extra context
    const s = await signups.findOne({ id: p.signupId }) || { id: p.signupId, name: p.name };
    const ev = await events.findOne({ id: p.eventId }) || { id: p.eventId, title: '(unknown event)' };
    res.render('verify', { valid: true, payload: p, signup: s, event: ev });
  } catch (e) {
    console.error('Verify error', e);
    res.status(500).send('Verification failed');
  }
});

// Certificate PDF generation (uses puppeteer when available). If puppeteer is not installed,
// this endpoint will return the HTML certificate and a message with instructions to install puppeteer.
app.get('/certificate/:signupId/pdf', async (req, res) => {
  const s = await signups.findOne({ id: req.params.signupId });
  if (!s) return res.status(404).send('Not found');
  const ev = await events.findOne({ id: s.eventId });
  // render certificate HTML first
  req.app.render('certificate', { s, ev }, async (err, html) => {
    if (err) return res.status(500).send('Render error');
    try {
      let puppeteer;
      try { puppeteer = require('puppeteer'); } catch (e) { puppeteer = null; }
      if (!puppeteer) {
        // fallback: return HTML with instruction
        return res.send(`<p>Puppeteer not installed on this system. To enable PDF generation run: <code>npm install puppeteer</code></p>${html}`);
      }
      const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
      await browser.close();
      // optionally save to disk for record-keeping
      try {
        const certDir = path.join(__dirname, 'public', 'certs');
        if (!fs.existsSync(certDir)) fs.mkdirSync(certDir, { recursive: true });
        const outPath = path.join(certDir, `${s.id}.pdf`);
        fs.writeFileSync(outPath, pdfBuffer);
      } catch (e) { console.error('Cert write error', e); }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="certificate_${s.name.replace(/\s+/g,'_')}.pdf"`);
      res.send(pdfBuffer);
    } catch (e) {
      console.error('PDF generation error', e);
      return res.status(500).send('PDF generation failed');
    }
  });
});

// Reminder cron: run hourly and send reminders for events starting ~24h from now
if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_CRON !== 'true') {
  cron.schedule('0 * * * *', async () => {
    try {
      const now = new Date();
      const in24hMin = new Date(now.getTime() + 23*60*60*1000);
      const in24hMax = new Date(now.getTime() + 25*60*60*1000);
      const upcoming = await events.find({ date: { $gte: in24hMin, $lte: in24hMax } });
      for (const ev of upcoming) {
        const s = await signups.find({ eventId: ev.id, reminded: false });
        for (const row of s) {
          const mail = {
            from: process.env.FROM_EMAIL || 'no-reply@example.com',
            to: row.email,
            subject: `Reminder: ${ev.title} tomorrow`,
            text: `Hi ${row.name}, this is a reminder that you're signed up for ${ev.title} on ${new Date(ev.date).toLocaleString()}.`
          };
          transporter.sendMail(mail).catch(() => {});
          // optional SMS reminder
          if (twilioClient && row.phone) {
            try { await twilioClient.messages.create({ body: `Reminder: ${ev.title} tomorrow at ${new Date(ev.date).toLocaleString()}`, from: process.env.TWILIO_FROM, to: row.phone }); } catch(e) { console.error('Twilio reminder error', e); }
          }
          await signups.update({ id: row.id }, { $set: { reminded: true } });
        }
      }
    } catch (err) { console.error('Reminder cron err', err); }
  });
}

if (require.main === module) {
  // Start HTTP or HTTPS based on env
  if (process.env.ENABLE_HTTPS === 'true' && process.env.SSL_KEY_PATH && process.env.SSL_CERT_PATH) {
    try {
      const https = require('https');
      const key = fs.readFileSync(process.env.SSL_KEY_PATH);
      const cert = fs.readFileSync(process.env.SSL_CERT_PATH);
      const server = https.createServer({ key, cert }, app);
      try {
        io = new IOServer(server, { cors: { origin: '*' } });
        if (process.env.NODE_ENV !== 'test') {
          io.on('connection', socket => {
            console.log('Client connected', socket.id);
            socket.on('disconnect', () => { if (process.env.NODE_ENV !== 'test') console.log('Client disconnected', socket.id); });
          });
        }
      } catch(e) { console.error('Socket.IO init error', e); }
      server.listen(PORT, () => console.log(`HTTPS Server running on https://localhost:${PORT}`));
    } catch (e) {
      console.error('Unable to start HTTPS server, falling back to HTTP', e);
      app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
    }
  } else {
    // create HTTP server and attach socket.io
    const server = http.createServer(app);
    try {
      io = new IOServer(server, { cors: { origin: '*' } });
      if (process.env.NODE_ENV !== 'test') {
        io.on('connection', socket => {
          console.log('Client connected', socket.id);
          socket.on('disconnect', () => { if (process.env.NODE_ENV !== 'test') console.log('Client disconnected', socket.id); });
        });
      }
    } catch (e) { console.error('Socket.IO init error', e); }
    server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
  }
}

module.exports = app;
