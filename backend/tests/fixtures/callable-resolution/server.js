const http = require('http');
const https = require('https');
const express = require('express');
const helmet = require('helmet');
const SessionHandler = require('./sessionHandler');
const UserController = require('./controllers/users');
const InvoiceController = require('./controllers/invoices');

const app = express();
app.use(helmet());

const sessionHandler = new SessionHandler({});
const isLoggedIn = sessionHandler.isLoggedInMiddleware;
const userCtrl = new UserController();
const invoiceCtrl = new InvoiceController();

app.get('/users', isLoggedIn, userCtrl.list);
app.get('/invoices', isLoggedIn, invoiceCtrl.list);
app.get('/profile', isLoggedIn, sessionHandler.profile);
app.get('/inline', (req, res) => {
  res.send('ok');
});
app.get('/missing', missingMiddleware, (req, res) => res.end());

http.createServer(app);
https.createServer({}, app);
