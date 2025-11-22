const express = require('express');
const { v4: uuidv4 } = require('uuid');
const nodemailer = require('nodemailer');
const { volunteers } = require('../db');

function makeRouter(){
  const router = express.Router();

  // Create a transporter similar to server.js (respects env toggles)
  let transporter;
  if (process.env.NODE_ENV === 'test' || process.env.DISABLE_TRANSPORTER === 'true') {
    transporter = { sendMail: async () => Promise.resolve() };
  } else {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: process.env.SMTP_PORT || 587,
      secure: false,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
  }

  router.get('/register', (req, res) => res.render('volunteer_register', { error: null, success: null }));
  router.post('/register', async (req, res) => {
    try {
      const { name, email, phone, skills } = req.body;
      if (!name || !email) {
        if (req.headers['x-requested-with'] === 'XMLHttpRequest' || req.headers.accept?.includes('application/json')) {
          return res.status(400).json({ error: 'Name and email required' });
        }
        return res.render('volunteer_register', { error: 'Name and email required', success: null });
      }
      const rec = { id: uuidv4(), name, email, phone: phone||null, skills: skills||'', status: 'pending', createdAt: new Date() };
      await volunteers.insert(rec);
      // notify organizer
      const mail = {
        from: process.env.FROM_EMAIL || 'no-reply@example.com',
        to: process.env.FROM_EMAIL || 'organizer@example.com',
        subject: `New volunteer request: ${name}`,
        text: `${name} (${email}) applied to volunteer. Review at ${req.protocol}://${req.get('host')}/organizer/requests`
      };
      transporter.sendMail(mail).catch(()=>{});
      
      // Handle AJAX requests
      if (req.headers['x-requested-with'] === 'XMLHttpRequest' || req.headers.accept?.includes('application/json')) {
        return res.json({ success: true, message: 'Request submitted. Organizer will review.' });
      }
      res.render('volunteer_register', { error: null, success: 'Request submitted. Organizer will review.' });
    } catch (e) { 
      console.error(e); 
      if (req.headers['x-requested-with'] === 'XMLHttpRequest' || req.headers.accept?.includes('application/json')) {
        return res.status(500).json({ error: 'Unable to submit' });
      }
      res.render('volunteer_register', { error: 'Unable to submit', success: null }); 
    }
  });

  // Admin requests endpoints (use ensureAuth in server when mounting)
  router.get('/organizer/requests', async (req, res) => {
    const pending = await volunteers.find({ status: 'pending' }).sort({ createdAt: 1 });
    res.render('admin_requests', { pending });
  });

  router.post('/organizer/requests/:id/accept', async (req, res) => {
    const id = req.params.id;
    const v = await volunteers.findOne({ id });
    if (!v) return res.redirect('/organizer/requests');
    await volunteers.update({ id }, { $set: { status: 'active', approvedAt: new Date() } });
    transporter.sendMail({ from: process.env.FROM_EMAIL || 'no-reply@example.com', to: v.email, subject: 'Volunteer request accepted', text: `Hi ${v.name}, your volunteer request has been accepted. Thank you!` }).catch(()=>{});
    res.redirect('/organizer/requests');
  });

  router.post('/organizer/requests/:id/reject', async (req, res) => {
    const id = req.params.id;
    const v = await volunteers.findOne({ id });
    if (!v) return res.redirect('/organizer/requests');
    await volunteers.update({ id }, { $set: { status: 'rejected', decidedAt: new Date() } });
    transporter.sendMail({ from: process.env.FROM_EMAIL || 'no-reply@example.com', to: v.email, subject: 'Volunteer request declined', text: `Hi ${v.name}, your volunteer request has been declined.` }).catch(()=>{});
    res.redirect('/organizer/requests');
  });

  return router;
}

module.exports = makeRouter;
