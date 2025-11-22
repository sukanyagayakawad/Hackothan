process.env.NODE_ENV = 'test';
const request = require('supertest');
const app = require('../server');

describe('Basic app routes', () => {
  test('GET / returns 200', async () => {
    const res = await request(app).get('/');
    expect(res.statusCode).toBe(200);
  });
});
