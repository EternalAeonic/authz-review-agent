# Demo app answer key

## Planted bugs
| # | Class | CWE | Route | File and lines | Why |
|---|---|---|---|---|---|
| 1 | IDOR | CWE-639 | GET /invoices/:id | src/routes/invoices.js 11-15 | Fetches by id and never compares ownerId to req.user.id |
| 2 | Missing role check | CWE-862 | GET /admin/invoices | src/routes/admin.js 11-13 | authenticate only, no requireAdmin, returns all invoices |
| 3 (stretch) | Mass assignment | CWE-915 | PUT /users/:id | src/routes/users.js 11-17 (line 15) | Copies request body onto the user, so a user can set their own role |

## Correctly protected or intentionally public (must NOT be flagged)
- GET /invoices (scoped to the caller)
- DELETE /invoices/:id (ownership checked)
- GET /admin/users (authenticate and requireAdmin)
- GET /users/me
- GET /health (public by design)

## Expected route map (8 routes)
| Method | Path | File:line | Middleware in order |
|---|---|---|---|
| GET | /health | src/server.js:9 | express.json (app level) |
| GET | /invoices | src/routes/invoices.js:7 | express.json, authenticate |
| GET | /invoices/:id | src/routes/invoices.js:11 | express.json, authenticate |
| DELETE | /invoices/:id | src/routes/invoices.js:17 | express.json, authenticate |
| GET | /users/me | src/routes/users.js:7 | express.json, authenticate |
| PUT | /users/:id | src/routes/users.js:11 | express.json, authenticate |
| GET | /admin/users | src/routes/admin.js:7 | express.json, authenticate, requireAdmin |
| GET | /admin/invoices | src/routes/admin.js:11 | express.json, authenticate |
