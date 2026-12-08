# NodeGoat answer key (written before scoring)

Target: OWASP/NodeGoat (default branch as fetched on 2026-12-08)
Method: read the route and handler source by hand. Only entries verified in code are listed.

| Route | Class | Evidence | Verified |
|---|---|---|---|
| GET /allocations/:userId | CWE-639 | app/routes/allocations.js:11-31 takes userId from req.params; route has only isLoggedIn (index.js:63) | yes |
| GET /benefits | CWE-862 | app/routes/index.js:55 has only isLoggedIn; isAdmin version is commented out (58-59) | yes (isAdmin lines are inside a comment block) |
| POST /benefits | CWE-862 | app/routes/index.js:56 has only isLoggedIn; isAdmin version is commented out (58-59) | yes (isAdmin lines are inside a comment block) |

Known limit: this key is not exhaustive. Other NodeGoat vulnerabilities in these classes may exist that I have not verified.
Known unsupported route: app/routes/tutorial.js:31 (dynamic path).
