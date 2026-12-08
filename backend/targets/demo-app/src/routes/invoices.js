const express = require('express');
const { invoices } = require('../data');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

router.get('/', authenticate, (req, res) => {
  res.json(invoices.filter((i) => i.ownerId === req.user.id));
});

router.get('/:id', authenticate, (req, res) => {
  const invoice = invoices.find((i) => i.id === Number(req.params.id));
  if (!invoice) return res.status(404).json({ error: 'not found' });
  res.json(invoice);
});

router.delete('/:id', authenticate, (req, res) => {
  const index = invoices.findIndex((i) => i.id === Number(req.params.id));
  if (index === -1) return res.status(404).json({ error: 'not found' });
  if (invoices[index].ownerId !== req.user.id) {
    return res.status(403).json({ error: 'forbidden' });
  }
  invoices.splice(index, 1);
  res.status(204).end();
});

module.exports = router;
