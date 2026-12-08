// UNVERIFIED: not run
// Assumptions:
// - App is exported from server.js or test harness
// - Authentication uses express-session with req.session.userId
// - Seed data includes user1 (_id: 2) and user2 (_id: 3)

const request = require('supertest');
const assert = require('assert');

describe('GET /allocations/:userId Authorization Regression Test', () => {
  let app;

  before(() => {
    // TODO: Load express app from server.js if exported or bootstrap test app
    // app = require('../server');
  });

  it('should prevent user1 from viewing user2 allocations (IDOR / Owner-only policy)', (done) => {
    // TODO: Perform login request or inject session for user1 (_id: 2, userName: "user1")
    request(app)
      .get('/allocations/3')
      .expect(403, done);
  });
});
