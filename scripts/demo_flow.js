const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const ejs = require('ejs');
const { v4: uuidv4 } = require('uuid');
const { events, signups } = require('../db');

async function ensureDir(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); }

async function main() {
  const qrcDir = path.join(__dirname, '..', 'public', 'qrcodes');
  const certDir = path.join(__dirname, '..', 'public', 'certs');
  await ensureDir(qrcDir);
  await ensureDir(certDir);

  // Create event
  const id = uuidv4();
  const now = Date.now();
  const roles = [ { key: `r0_${now}`, title: 'Role A', slots: 1 }, { key: `r1_${now}`, title: 'Role B', slots: 1 } ];
  const ev = { id, title: `Demo Event ${now}`, date: new Date(), description: 'Demo event', roles, createdAt: new Date(), durationHours: 1 };
  // QR for event
  try {
    const url = `http://localhost:3000/event/${id}`;
    const dataUrl = await QRCode.toDataURL(url);
    const base64 = dataUrl.split(',')[1];
    const buf = Buffer.from(base64, 'base64');
    const pngPath = path.join(qrcDir, `QR_demo_${id}.png`);
    fs.writeFileSync(pngPath, buf);
    ev.qrPath = `/qrcodes/QR_demo_${id}.png`;
    ev.qr = dataUrl;
  } catch (e) { console.error('Event QR error', e); }

  await events.insert(ev);
  console.log('Created event:', ev.id, ev.title, ev.qrPath || '(no qr)');

  // Create two signups
  const s1 = { id: uuidv4(), eventId: ev.id, name: 'Demo Alice', email: 'alice.demo@example.com', roleKey: roles[0].key, createdAt: new Date(), cancelToken: uuidv4(), reminded: false };
  const s2 = { id: uuidv4(), eventId: ev.id, name: 'Demo Bob', email: 'bob.demo@example.com', roleKey: roles[1].key, createdAt: new Date(), cancelToken: uuidv4(), reminded: false };
  await signups.insert(s1);
  await signups.insert(s2);

  // Generate signup QR for s1 and s2
  for (const s of [s1, s2]) {
    try {
      const checkinUrl = `http://localhost:3000/kiosk/checkin?token=${s.cancelToken}`;
      const dataUrl = await QRCode.toDataURL(checkinUrl);
      const base64 = dataUrl.split(',')[1];
      const buf = Buffer.from(base64, 'base64');
      const pngPath = path.join(qrcDir, `signup-${s.id}.png`);
      fs.writeFileSync(pngPath, buf);
      await signups.update({ id: s.id }, { $set: { qrPath: `/qrcodes/signup-${s.id}.png` } });
      console.log('Wrote signup QR:', pngPath, 'checkin url ->', checkinUrl);
    } catch (e) { console.error('Signup QR error', e); }
  }

  // Mark s1 as attended
  await signups.update({ id: s1.id }, { $set: { attended: true, hours: ev.durationHours || 0 } });
  console.log('Marked attended:', s1.email);

  // Render certificate HTML and generate PDF for attended only
  const attended = await signups.find({ eventId: ev.id, attended: true });
  if (!attended || attended.length === 0) {
    console.log('No attended volunteers; nothing to generate.');
    return;
  }

  // Try puppeteer
  let puppeteer = null;
  try { puppeteer = require('puppeteer'); } catch(e) { puppeteer = null; }

  for (const s of attended) {
    try {
      const templatePath = path.join(__dirname, '..', 'views', 'certificate.ejs');
      const html = await ejs.renderFile(templatePath, { s, ev });
      if (!puppeteer) {
        const outHtml = path.join(certDir, `${s.id}.html`);
        fs.writeFileSync(outHtml, html);
        console.log('Puppeteer not installed, wrote HTML certificate to', outHtml);
        continue;
      }
      const browser = await puppeteer.launch({ args: ['--no-sandbox','--disable-setuid-sandbox'] });
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'networkidle0' });
      const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
      await page.close();
      await browser.close();
      const outPath = path.join(certDir, `${s.id}.pdf`);
      fs.writeFileSync(outPath, pdfBuffer);
      console.log('Wrote certificate PDF for', s.name, '->', outPath);
    } catch (e) {
      console.error('Certificate generation error for', s.email, e);
    }
  }

  console.log('Demo flow completed.');
}

main().catch(e=>{ console.error(e); process.exit(1); });
