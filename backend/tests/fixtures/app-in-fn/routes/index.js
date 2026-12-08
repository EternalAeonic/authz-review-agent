const tutorialRouter = require('./tutorial');

function requireAuth(req, res, next) {
  next();
}

module.exports = function (targetApp, db) {
  targetApp.get('/home', (req, res) => res.send('home'));
  targetApp.use(requireAuth);
  targetApp.use('/tutorial', tutorialRouter);
};
