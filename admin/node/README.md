# Autoline admin — Node edition

The same admin app as `admin/worker/`, rebuilt on Express and Passport so it runs on any
Node host. Same features, same API, same page. The Worker version remains in the
repository; the two are alternatives, not layers.

| | Worker | This |
|---|---|---|
| Runtime | Cloudflare Workers | Node 20+ |
| Auth | Cloudflare Access (SSO) | Passport local, invitation only |
| Config | `wrangler.toml` + `wrangler secret` | `.env` / host environment panel |
| Deploy | `wrangler deploy` | `git push` (host builds) |
| Datastore | the GitHub repository | the GitHub repository |

## What it does

Reads and writes the manifests that drive the published site. The repository is the
datastore — nothing is cached here, so the admin always shows what is actually committed,
and every change is a commit that CI re-renders.

- **Vehicles / catalogues** — add, edit, activate, deactivate, delete
- **Promote** — copy approved items development → review → production
- **Assistant** — turn a plain-English description into a draft item (optional)
- **Deploy chip** — the state of the most recent CI run

## Run it locally

```
cp .env.example .env     # then fill in GITHUB_TOKEN and SESSION_SECRET
npm install
npm run invite -- you@example.com "Your Name" --save
npm start
```

Then <http://localhost:3000>, and sign in with the password `invite` printed.

## Accounts

There is no signup route. The roster is the `APP_USERS` environment variable, so the only
way to get an account is for someone who can edit the environment to put you there.

```
npm run invite -- omar@example.com "Omar Anwar"           # prints the value to paste
npm run invite -- omar@example.com "Omar Anwar" --save    # writes it into .env
```

Either prints a one-time password to hand over. Each run merges with the roster already
in the environment, so inviting a second person does not drop the first. Passwords are
bcrypt hashed at 12 rounds; the plaintext is never stored, so a lost password is
re-issued rather than recovered.

On a host, use the plain form and paste the value into the environment panel — `--save`
writes to a local `.env`, which a deployed instance does not read.

**Removing someone from `APP_USERS` ends their session at their next request** — only the
email is kept in the session cookie, and it is looked up against the roster every time.

### Why the roster is in an environment variable

The free hosting tier has no persistent disk, so a users table would be wiped on every
restart — and a free instance restarts whenever it wakes from idle. A roster of two or
three people fits in a config value, and the bcrypt hashes are safe to put there.

If this ever needs real accounts, self-service password changes or an audit trail,
replace `loadRoster()` in `lib/auth.js` with a database query. Nothing else changes.

## Deploying free, on Render

1. Push this repository to GitHub (it is already there).
2. [dashboard.render.com](https://dashboard.render.com) → **New** → **Web Service** →
   connect `Cloudstrucc/automotive-studio`.
3. Settings:
   - **Root Directory** `admin/node`
   - **Build Command** `npm ci`
   - **Start Command** `npm start`
   - **Instance Type** `Free`
4. **Environment** — add `GITHUB_TOKEN`, `ANTHROPIC_API_KEY`, `APP_USERS`,
   `SESSION_SECRET`, and the four plain values from `.env.example`
   (`GITHUB_REPO`, `GITHUB_BRANCH`, `TARGET_ENV`, `ALLOW_PREFIXES`), plus
   `NODE_ENV=production`.
5. **Create Web Service.** The public URL is `https://<name>.onrender.com`.

`render.yaml` in this folder declares all of that, if you would rather point Render's
Blueprint at it than fill the form.

**The free instance sleeps after 15 minutes idle**, so the first request after a quiet
spell takes about 50 seconds. `/healthz` is unauthenticated for exactly this reason —
point an uptime pinger at it to keep the instance warm.

Any Node host works the same way: root directory `admin/node`, `npm ci`, `npm start`, and
those environment variables.

## The GitHub token

A fine-grained personal access token scoped to this one repository:

- **Contents: Read and write** — manifests and source photos
- **Actions: Read** — the deploy chip

Nothing else. The token never reaches the browser; the page calls this server, and this
server calls GitHub.

## Safety boundaries

These are enforced on the server, because the page is not the only possible caller.

- **`ALLOW_PREFIXES`** bounds `POST /write`. Nothing outside those prefixes can be written
  or deleted, so even a leaked session cannot reach `.github/workflows/`, `build.py` or
  `tools/`. `review/` and `production/` are deliberately absent.
- **Promotion** never accepts a path from its caller. It takes an environment name, which
  must be one of three known values, and slugs matching `^[a-z0-9][a-z0-9-]*$`; every path
  it writes it constructs itself.
- **A published item must have a photo and a real category**, and must be written into the
  folder its category names. Nothing in the orphan pen may be published.
- **Login is throttled** at 8 attempts per IP and address per 15 minutes, and an unknown
  address costs the same time as a known one, so the form cannot be used to enumerate the
  roster.
- **Session cookies** are `httpOnly`, `sameSite=lax` and `secure` in production. Lax is
  what stops a cross-site POST carrying the session.

## The page

`workspace.html` is read from `../worker/workspace.html` at startup so the two versions of
the admin cannot drift. Two lines are rewritten in memory for this app's own session
handling: the sign-out link, and the session label on the profile page. If that file is
ever missing, `public/workspace.html` is used instead.

## API

Every route but `/healthz` and `/login` requires a session.

| Route | Does |
|---|---|
| `GET /` | the workspace page |
| `GET /login`, `POST /login`, `GET /logout` | sessions |
| `GET /healthz` | liveness, unauthenticated |
| `GET /api/me` | who is signed in |
| `GET /api/items?env=` | the catalogues and their items |
| `GET /api/build` | the state of the most recent CI run |
| `POST /api/plan` | description → validated draft item |
| `POST /write` | commits files to allowlisted paths, in one commit |
| `POST /api/promote` | copies items between environments |

Writes go through the git data API as a single commit — blobs, then a tree, then a commit,
then the ref. The contents API would be shorter but commits one file at a time, leaving
the repository half-updated if a photo failed after its manifest landed, and triggering a
rebuild per file.

Promotion reuses existing blob SHAs rather than uploading, so promoting a vehicle with
four photos transfers no image bytes at all.
