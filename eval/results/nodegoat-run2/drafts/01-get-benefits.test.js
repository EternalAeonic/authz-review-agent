// UNVERIFIED: not run
// Assumptions:
// - App is exported from server.js or configured for supertest testing
// - Authentication uses express-session cookies
// - Seed data includes a non-admin user with ID 2

const request = require('supertest');
const express = require('express');
// TODO: import app from server.js if exported, or initialize app

describe('GET /benefits Authorization Regression Test', () => {
  it('should deny access to non-admin logged-in users with 302 or 403', async () => {
    // TODO: supply valid session cookie for non-admin user (userId: 2, userName: user1)
    const res = await request(app)
      .get('/benefits')
      .set('Cookie', ['session=non_admin_session_cookie']);
    // Depending on session implementation, redirection to login (302) or forbidden (403/404) is expected
    expect([302, 403, 404]).toContain(res.status);
  });
});
