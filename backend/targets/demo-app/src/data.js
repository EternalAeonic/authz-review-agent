const users = [
  { id: 1, name: 'Alice', role: 'user' },
  { id: 2, name: 'Bob', role: 'user' },
  { id: 3, name: 'Admin', role: 'admin' },
];

const invoices = [
  { id: 101, ownerId: 1, amount: 120 },
  { id: 102, ownerId: 2, amount: 250 },
];

module.exports = { users, invoices };
