// UNVERIFIED: not run
// Assumptions:
// - App is exported from server.js
// - Authentication uses express-session and cookie-based sessions
// - Seed data includes a regular user 'user1' (id: 2) who is not an administrator

const request = require('supertest');
const { app } = require('../server');

describe('Authorization check for GET /benefits', () => {
    // TODO: Assumes session handling allows setting a non-admin user session or cookie for testing
    it('should return 403 or redirect/block non-admin users from accessing benefits', async () => {
        const agent = request.agent(app);
        // Simulate login as a regular user (user1 has _id: 2 and is not an admin)
        await agent
            .post('/login')
            .send({ userName: 'user1', password: 'User1_123' });

        const res = await agent.get('/benefits');
        // Expecting either 403 Forbidden or redirection/unauthorized handling
        expect([401, 403, 302]).toContain(res.status);
    });
});
