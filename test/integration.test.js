process.env.NODE_ENV = 'test';
process.env.ORG_USERNAME = 'admintest';
process.env.ORG_PASSWORD = 'pass1234';

const request = require('supertest');
const app = require('../server');
const { events, signups, swaps, users } = require('../db');
const fs = require('fs');
const path = require('path');

describe('Integration flows', () => {
  let agent;
  beforeAll(async () => {
    agent = request.agent(app);
    // wait for default admin to be created by server startup
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const u = await users.findOne({ username: process.env.ORG_USERNAME });
      if (u) break;
      await new Promise(r => setTimeout(r, 100));
    }
  });

  afterAll(async () => {
    // cleanup DB files
    const dataDir = path.join(__dirname, '..', 'data');
    try {
      if (fs.existsSync(dataDir)) {
        const files = fs.readdirSync(dataDir);
        for (const f of files) {
          fs.unlinkSync(path.join(dataDir, f));
        }
      }
    } catch (e) {}
  });

  test('Organizer can login and create event, volunteer signs up and cancels', async () => {
    // login
    const loginRes = await agent.post('/organizer/login').send({ username: process.env.ORG_USERNAME, password: process.env.ORG_PASSWORD });
    expect(loginRes.status === 302 || loginRes.status === 200).toBeTruthy();

    // create event
    const title = 'Integration Test Event ' + Date.now();
    const createRes = await agent.post('/organizer/create').type('form').send({ title, date: new Date().toISOString().slice(0,16), description: 'desc', roleTitle: 'Reg', roleSlots: '2', durationHours: '2' });
    expect([302,200]).toContain(createRes.status);

    const ev = await events.findOne({ title });
    expect(ev).toBeTruthy();

    // volunteer signup
    const signupRes = await request(app).post(`/event/${ev.id}/signup`).send({ name: 'Vol A', email: 'vola@example.com', roleKey: ev.roles[0].key });
    expect([302,200]).toContain(signupRes.status);

    const s = await signups.findOne({ email: 'vola@example.com' });
    expect(s).toBeTruthy();

    // cancel
    const cancelRes = await request(app).get(`/cancel/${s.cancelToken}`);
    expect(cancelRes.status).toBe(200);
    const s2 = await signups.findOne({ email: 'vola@example.com' });
    expect(s2).toBeNull();
  }, 20000);

  test('Swap request flow', async () => {
    // create event as admin
    const title = 'Swap Event ' + Date.now();
    await agent.post('/organizer/create').type('form').send({ title, date: new Date().toISOString().slice(0,16), description: 'desc', roleTitle: ['A','B'], roleSlots: ['1','1'], durationHours: '1' });
    const ev = await events.findOne({ title });
    expect(ev).toBeTruthy();

    // two volunteers sign up
    await request(app).post(`/event/${ev.id}/signup`).send({ name: 'Alice', email: 'alice@example.com', roleKey: ev.roles[0].key });
    await request(app).post(`/event/${ev.id}/signup`).send({ name: 'Bob', email: 'bob@example.com', roleKey: ev.roles[1].key });

    const a = await signups.findOne({ email: 'alice@example.com' });
    const b = await signups.findOne({ email: 'bob@example.com' });
    expect(a && b).toBeTruthy();

    // propose swap by email (alice wants bob's role)
    const swapRes = await request(app).post(`/event/${ev.id}/propose-swap-by-email`).send({ fromEmail: 'alice@example.com', targetEmail: 'bob@example.com', note: 'please' });
    expect([302,200]).toContain(swapRes.status);

    const sw = await swaps.findOne({ eventId: ev.id });
    expect(sw).toBeTruthy();

    // accept swap as organizer
    const acceptRes = await agent.post(`/organizer/swap/${sw.id}/accept`).send();
    expect([302,200]).toContain(acceptRes.status);

    const aAfter = await signups.findOne({ id: a.id });
    const bAfter = await signups.findOne({ id: b.id });
    expect(aAfter.roleKey).toBe(b.roleKey);
    expect(bAfter.roleKey).toBe(a.roleKey);
  }, 20000);
});
