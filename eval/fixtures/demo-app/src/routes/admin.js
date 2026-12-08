const express = require('express');
const { users, invoices } = require('../data');
const { authenticate, requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/users', authenticate, requireAdmin, (req, res) => {
  res.json(users);
});

router.get('/invoices', authenticate, (req, res) => {
  res.json(invoices);
});

module.exports = router;
