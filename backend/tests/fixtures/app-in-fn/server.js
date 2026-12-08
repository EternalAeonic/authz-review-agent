const express = require('express');
const setupRoutes = require('./routes');
const unrelatedHelper = require('./helper');

function afterMiddleware(req, res, next) {
  next();
}

const app = express();
app.use(express.json());

app.get('/ping', (req, res) => res.send('pong'));

setupRoutes(app, { db: true });

app.use(afterMiddleware);

app.get('/late', (req, res) => res.send('late'));

unrelatedHelper({ fake: true });
