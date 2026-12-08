const { users } = require('../data');

function authenticate(req, res, next) {
  const id = Number(req.header('x-user-id'));
  const user = users.find((u) => u.id === id);
  if (!user) return res.status(401).json({ error: 'unauthenticated' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
  next();
}

module.exports = { authenticate, requireAdmin };
