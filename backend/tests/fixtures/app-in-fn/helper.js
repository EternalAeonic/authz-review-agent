module.exports = function unrelatedHelper(app) {
  app.get('/should-not-appear', (req, res) => res.send('nope'));
};
