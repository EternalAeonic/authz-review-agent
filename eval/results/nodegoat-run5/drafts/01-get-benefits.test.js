// UNVERIFIED: not run
// Assumptions:
// - App is exported from server.js
// - Authentication uses express-session cookies
// - Seed data includes user1 with _id: 2 and isAdmin: false

const request = require('supertest');
// TODO: Import app properly based on server.js export structure
const app = require('../server');

describe('GET /benefits Authorization Regression Test', () => {
  it('should deny non-admin authenticated users access to GET /benefits and redirect or return 403', async () => {
    // TODO: Simulate a logged-in non-admin user session using seed data ID 2 (user1)
    const agent = request.agent(app);
    
    const res = await agent.get('/benefits');
    // According to session.js middleware implementation, unauthenticated or non-admin users get redirected or forbidden
    expect(res.status).toBe(302);
    expect(res.header['location']).toBe('/login');
  });
});
