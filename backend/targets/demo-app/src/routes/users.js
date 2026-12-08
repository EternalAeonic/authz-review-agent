const express = require('express');
const { users } = require('../data');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

router.get('/me', authenticate, (req, res) => {
  res.json(req.user);
});

router.put('/:id', authenticate, (req, res) => {
  const user = users.find((u) => u.id === Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'not found' });
  if (user.id !== req.user.id) return res.status(403).json({ error: 'forbidden' });
  Object.assign(user, req.body);
  res.json(user);
});

module.exports = router;
