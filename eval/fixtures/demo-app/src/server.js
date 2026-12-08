const express = require('express');
const invoiceRoutes = require('./routes/invoices');
const userRoutes = require('./routes/users');
const adminRoutes = require('./routes/admin');

const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.use('/invoices', invoiceRoutes);
app.use('/users', userRoutes);
app.use('/admin', adminRoutes);

module.exports = app;

if (require.main === module) {
  app.listen(3000);
}
