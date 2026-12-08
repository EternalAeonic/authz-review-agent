# NodeGoat Evaluation Log

## Failed Attempts (Commit `128394cdea80d9b7a8c91c22c02e9612f02fbd02`, `gemini-3.5-flash-lite`)

### `nodegoat-run1` (Failed — HTTP 503 UNAVAILABLE)
- **Directory**: `eval/results/nodegoat-run1/` (preserved, not overwritten)
- **Status**: `failed` during `draft_tests_and_comments` (3rd finding)
- **Error**: `LLM request failed with HTTP 503: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.`
- **Partial artifacts**: `audit.json`, `events.json`, `findings.json`, `metadata.json`, `drafts/01-get-benefits.test.js`, `drafts/02-post-benefits.test.js`

### `nodegoat-run2` (Failed — JSON Parse Error)
- **Directory**: `eval/results/nodegoat-run2/` (preserved, committed at `3df2af4`)
- **Status**: `failed` during `draft_tests_and_comments` (3rd finding)
- **Error**: `Bad escaped character in JSON at position 357 (line 2 column 356)`
- **Partial artifacts**: `audit.json`, `events.json`, `findings.json`, `metadata.json`, `drafts/01-get-benefits.test.js`, `drafts/02-post-benefits.test.js`

## Completed Runs (Code Commit `73a7e09a3e8543274c580257949039b78893c592`, `gemini-3.5-flash-lite`)

| Run | Status | Stages Completed | Findings | Verified | Answer Key (Caught / Missed / Extra) | Total Runtime |
|---|---|---|---|---|---|---|
| `nodegoat-run3` | `awaiting_review` | 6 / 6 | 3 | 3 / 3 | 3 / 0 / 0 | 30,806 ms |
| `nodegoat-run4` | `awaiting_review` | 6 / 6 | 3 | 3 / 3 | 3 / 0 / 0 | 31,785 ms |
| `nodegoat-run5` | `awaiting_review` | 6 / 6 | 3 | 3 / 3 | 3 / 0 / 0 | 27,406 ms |
