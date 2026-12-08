# NodeGoat @ c5cb68a7084e4ae7dcc60e6a98768720a81841e8

| ID | Route | Bug class | Evidence | Verified by hand |
|----|-------|-----------|----------|------------------|
| NG1 | GET /allocations/:userId | IDOR (CWE-639) | app/routes/allocations.js:16-23 | yes |
| NG2 | GET /benefits | Missing role check (CWE-862) | app/routes/index.js:55 | yes |
| NG3 | POST /benefits | Missing role check (CWE-862) | app/routes/index.js:56 | yes |

## Not counted (decided before any AI run)
- GET/POST /memos: all users see all memos. Intent unclear (may be a shared board).
  A flag here is reported separately, not as a hit or a false alarm.
- eval() in contributions.js: injection, out of scope.
