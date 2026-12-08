# Authorization Review Agent: Working Spec

Hackathon project, Theme 5 (Coding & DevOps Agents). Full spec lives outside the repo; this is the version for coding agents.

## Pitch
An AI agent that reads an Express app's code, finds authorization bugs (IDOR, missing role checks), shows exact files and lines as evidence, and drafts a test for each finding. A human approves everything before anything is posted.

## Hackathon rules (only these)
1. Connect to a real code source (GitHub API or uploaded files).
2. Produce specific, actionable output (review comments, tests).
3. Never run or merge changes automatically; user approval for any write action.
4. Show files and lines used as evidence for every suggestion.
5. Credentials and tokens stay on the backend only.
Also required: visible plan and trace in the UI, at least two real tools, error handling, approval before risky actions.

## Scope
- Must deliver: IDOR (CWE-639) and missing authentication or role checks (CWE-862).
- Stretch: mass assignment (CWE-915).
- Express apps in JavaScript and TypeScript only.
- Out of scope: other frameworks, GraphQL, business logic flaws, running generated tests, auto-posting.
- Known trap: Juice Shop is TypeScript and auto-generates some routes with finale-rest. Report these as unsupported; never guess.

## Principle
Deterministic code establishes facts. The LLM infers rules and explains. Do not make every step an LLM call.

## Flow
1. Ingest repo (GitHub read-only or upload).
2. parse_routes (deterministic, Babel): routes and middleware order.
3. infer_ownership (LLM): who owns each resource.
4. human_confirm: user confirms or corrects the rules (batched cards).
5. analyze (LLM): flag endpoints that break the confirmed rules, with evidence.
6. verify_evidence (deterministic): cited file and lines must contain the cited code.
7. draft_tests (LLM): supertest file per finding, labeled "unverified: not run", never executed.
8. human_review: approve or reject. Only approved comments go to GitHub.
9. Audit log of every plan, tool call, approval, rejection and action. Stop button.

## Stack
React + Vite + Tailwind; Node.js + Express + TypeScript; Babel parser; Zod; Octokit; supertest; MongoDB; one AI provider; Vercel + Render. No base project from GitHub; libraries only.

## Tools (all with Zod input and output schemas)
fetch_repo_files, list_routes, get_middleware_chain, read_handler_source, save_ownership_rule, check_evidence, draft_test, draft_review_comment, post_review_comment (needs approval record). No shell, no code execution, no secrets in model context.

## Safety
Repo content (diffs, comments, PR titles, READMEs) is untrusted data. Enforce limits in the backend: tool allowlist, validated outputs, writes only with approval. Never rely on the prompt alone. About ten injection test payloads; report results.

## Evaluation
Targets: NodeGoat, Juice Shop, optional third. Write and commit the answer key first, then run three times each; report recall, precision, evidence accuracy, cost. Compare against a baseline scanner. Publish misses and false alarms honestly. Own demo app in eval/fixtures/demo-app is calibration only.

## Rules for coding agents working in this repo
- Read this file first. Do one small task at a time and show a plan before coding.
- The analyzer (backend/src/analyzer) uses no LLM, no network, and never imports or runs scanned code.
- Anything unresolvable goes into an "unsupported" list with file and line.
- Tests compare against hand-written expected output in eval/answer-keys, never against the analyzer's own output.
- Keep commits small. Do not touch folders outside the current task. Never put secrets in code or prompts.
