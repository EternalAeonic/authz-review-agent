// UNVERIFIED: not run
// Assumptions:
// - App is exported from server.js
// - Authentication uses session cookies via POST /login
// - Seed data includes user1 with ID 2 and user2 with ID 3

const request = require('supertest');
// TODO: import app correctly based on server.js export structure
const app = require('../server');

describe('GET /allocations/:userId IDOR check', () => {
  it('should not allow user1 to view user2 allocations', (done) => {
    request(app)
      .post('/login')
      .send({ userName: 'user1', password: 'User1_123' })
      .end((err, res) => {
        request(app)
          .get('/allocations/2')
          .expect(403, done);
      });
  });
});
