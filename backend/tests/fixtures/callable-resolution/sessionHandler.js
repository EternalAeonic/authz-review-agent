function SessionHandler(db) {
  this.isLoggedInMiddleware = function (req, res, next) {
    if (!req.session) return res.status(401).end();
    next();
  };

  this.profile = (req, res) => {
    res.json({ ok: true });
  };
}

module.exports = SessionHandler;
