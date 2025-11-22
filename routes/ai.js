const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { generateText, suggestRolesForEvent } = require('../services/aiProviders');
const { aiCalls } = require('../db');

function makeRouter() {
  const router = express.Router();

  // Simple in-memory rate limiter per session
  const aiRateMap = new Map();
  function aiRateLimit(req, res, next){
    try {
      const sid = req.sessionID || req.ip;
      const entry = aiRateMap.get(sid) || { count: 0, resetAt: Date.now() + (60*60*1000) };
      if (Date.now() > entry.resetAt) { entry.count = 0; entry.resetAt = Date.now() + (60*60*1000); }
      const limit = parseInt(process.env.AI_RATE_LIMIT || '60', 10);
      if (entry.count >= limit) return res.status(429).json({ error: 'AI rate limit exceeded' });
      entry.count += 1;
      aiRateMap.set(sid, entry);
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - entry.count)));
      next();
    } catch (e) { next(); }
  }

  router.post('/generate-description', aiRateLimit, async (req, res) => {
    const { title, context, provider } = req.body;
    if (!title) return res.status(400).json({ error: 'Missing title' });
    try {
      const prompt = `Write a friendly, concise event description for an event titled: "${title}". Context: ${context||''}`;
      const resp = await generateText(prompt, { maxTokens: 300, provider });
      const text = resp && resp.text ? resp.text : (typeof resp === 'string' ? resp : '');
      try { await aiCalls.insert({ id: uuidv4(), endpoint:'/ai/generate-description', provider: resp && resp.provider ? resp.provider : 'unknown', prompt: prompt.slice(0,1000), createdAt: new Date(), user: req.session && req.session.user ? req.session.user : null }); } catch(e){}
      return res.json({ success: true, text });
    } catch (e) { console.error('AI error', e); return res.status(500).json({ error: 'AI error' }); }
  });

  router.post('/suggest-roles', aiRateLimit, async (req, res) => {
    const { title, description, provider } = req.body;
    if (!title) return res.status(400).json({ error: 'Missing title' });
    try {
      const r = await suggestRolesForEvent({ title, description }, { provider });
      const roles = Array.isArray(r.roles) ? r.roles : (r.roles || []);
      const usedProvider = r.provider || (r && r.provider) || 'unknown';
      try { await aiCalls.insert({ id: uuidv4(), endpoint:'/ai/suggest-roles', provider: usedProvider, prompt: (`roles for ${title}`).slice(0,1000), createdAt: new Date(), user: req.session && req.session.user ? req.session.user : null }); } catch(e){}
      return res.json({ success: true, roles });
    } catch (e) { console.error('AI roles error', e); return res.status(500).json({ error: 'AI error' }); }
  });

  return router;
}

module.exports = makeRouter;
