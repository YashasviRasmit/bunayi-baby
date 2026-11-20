## What changed and why

<!-- A few sentences: what this changes, and the reason. -->

## How it was tested

<!-- npm test, npm run test:e2e, a check in the browser, ... -->

## Review checklist

- [ ] All GitHub checks are green (tests, Redis + coverage, browser tests). **Never merge with a red check.**
- [ ] New behaviour has a test (security-related changes especially).
- [ ] No secrets, `.env`, database files or customer data in the diff.
- [ ] Customer text is escaped (`html` template / `textContent`), SQL uses `?` placeholders only.
- [ ] New routes: rate limited, origin-checked for writes, and admin routes added to `ROUTES` (never `OPEN`).
- [ ] Database changes only add things (`CREATE TABLE IF NOT EXISTS`, new columns), so a rollback stays safe.
- [ ] Docs updated where needed: `README.md` (owner), `docs/API.md`, `docs/DATABASE.md`, `docs/OPERATIONS.md`.
