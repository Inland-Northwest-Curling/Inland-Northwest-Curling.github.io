# Setting up the site editor

Editors click **Edit site**, sign in with Google and press **Save**. Each Save goes to a small Cloudflare Worker
(`worker/`), which checks who they are and commits the change to this repository; GitHub Pages then publishes it
(a minute or two). Editors never use GitHub, and can only change what's in `content/`:

- `content/site.json` - every page, post, event, schedule entry, rate, the club details and the menu order.
- `content/images/` - images uploaded in the editor (shrunk in the browser to 1600 px on the long side first).
- `content/editors.json` - who may edit, and who is an admin (admins also get the editor's **Editors** tab). It holds
  no emails: each editor is a name, an admin flag and a code made from their email with a secret (HMAC-SHA-256 keyed
  with `EDITOR_SALT`), which can't be turned back into the email or checked against a guessed one without the secret.

Everything else (`index.html`, `sw.js`, ...) is code, changed only through git as usual.

Setting it up takes three things, about 30 minutes in all: a Google sign-in client, a GitHub App, and the Worker in
the Cloudflare dashboard. The Worker's address is already in `index.html`; the Google client ID goes there too. Nothing here costs money (Google Cloud with no paid APIs,
Cloudflare Workers' free plan, a free GitHub App).

Editors' emails never go in the repository: commit messages name the editor ("Edit by Sam: page Leagues").

## 1. The first admin

You are the first admin through the Worker's secret `FIRST_ADMIN_EMAIL` (step 4): that address is always an admin,
whether it's on the list or not, so `content/editors.json` starts empty and your email is never written anywhere public.
Once signed in, add the other editors (name, email, admin or not) in the editor's **Editors** tab.

## 2. Google sign-in (the client ID)

1. Go to <https://console.cloud.google.com/>, create a project (e.g. "INWCC site").
2. **APIs & Services > OAuth consent screen** (also called **Google Auth Platform**): choose **External**, fill in the
   app name ("INWCC site editor") and your email. Only the basic sign-in scopes are used (openid, email, profile),
   so no verification is needed. Under **Audience**, press **Publish app** so any Google account can sign in (in
   "Testing", only listed test users can) - the editors list, not Google, decides who may edit.
3. **Clients > Create client**: type **Web application**. Under **Authorized JavaScript origins** add
   `https://inwcurling.com` and `https://inland-northwest-curling.github.io`. For trying it locally, also add `http://localhost` and
   `http://localhost:8080` (Google accepts localhost; whether it accepts `http://127.0.0.1:8080` wasn't checked -
   the Worker accepts 127.0.0.1 only, so if Google refuses it, test against the live site). No redirect URIs.
4. Copy the **Client ID** (`....apps.googleusercontent.com`). It isn't secret; it goes in two places (steps 4 and 5).

## 3. The GitHub App (lets the Worker commit, to this repository only)

1. Open <https://github.com/organizations/Inland-Northwest-Curling/settings/apps/new>.
   - **GitHub App name:** e.g. `INWCC Site Editor` (must be unique on GitHub).
   - **Homepage URL:** `https://inland-northwest-curling.github.io/`
   - **Webhook:** untick **Active**.
   - **Repository permissions > Contents:** **Read and write**. (Metadata: read-only is added automatically.)
     Leave every other permission at **No access**.
   - **Where can this GitHub App be installed?** **Only on this account**.
   - **Create GitHub App.**
2. On the app's page, note the **App ID** (a number).
3. **Private keys > Generate a private key**: a `.pem` file downloads. Keep it until step 4, then delete it.
4. **Install App** (left menu) > **Install** next to Inland-Northwest-Curling > **Only select repositories** >
   `Inland-Northwest-Curling.github.io` > **Install**. The page you land on ends in
   `/settings/installations/<number>`: that number is the **Installation ID**.

If `main` gets branch protection that requires pull requests, add the app to the bypass list, or its commits are
refused.

## 4. The Worker in the Cloudflare dashboard

The Worker is one file, `worker/worker.js`, with no build step.

1. In <https://dash.cloudflare.com/> open **Workers & Pages** and the Worker `cool-glitter-7755` (the address
   `https://inwcc-editor.inwcurling.workers.dev`, already set in `index.html`). Use **Edit code**, replace
   everything in the editor with the contents of `worker/worker.js`, and **Deploy**. The compatibility date the
   dashboard picked is fine.
2. **Settings > Variables and Secrets > Add**, type **Secret**, one at a time:

   | Name | Value |
   |---|---|
   | `GITHUB_APP_ID` | the App ID (step 3) |
   | `GITHUB_INSTALLATION_ID` | the Installation ID (step 3) |
   | `GITHUB_APP_PRIVATE_KEY` | the whole contents of the `.pem` file, `-----BEGIN RSA PRIVATE KEY-----` to `-----END RSA PRIVATE KEY-----` |
   | `GOOGLE_CLIENT_ID` | the Client ID (step 2) |
   | `FIRST_ADMIN_EMAIL` | your own Google account's email |
   | `EDITOR_SALT` | a long random string, e.g. the output of `openssl rand -hex 32`; keep it unchanged |

   Then delete the `.pem` file. (Lost or leaked: generate a new key on the app's page, replace the secret, delete the
   old key there.) If `EDITOR_SALT` is ever changed, every listed editor's code stops matching: the first admin
   still gets in and adds them again.
3. Check: `curl -i -H "Origin: https://inland-northwest-curling.github.io" https://inwcc-editor.inwcurling.workers.dev/session`
   answers `401` with `{"error":"signin",...}`. From another origin it answers `403`.

The repository, branch and allowed addresses are constants at the top of `worker/worker.js`; change them there and paste it
again if the site moves (to another domain: `ALLOWED_ORIGINS`, and add the origin in Google's client too).

## 5. Switch the editor on

In `index.html`, near the top of the script, fill in:

```js
const GOOGLE_CLIENT_ID = "<the Client ID>";
```

Commit and push. Open the site, **Edit site**, sign in: you're in as admin, and the **Editors** tab adds the others.

## How the rules are kept (all in `worker/worker.js`)

- **Who:** every request carries the editor's Google ID token. The Worker checks its RS256 signature against Google's
  published keys, that it was issued by Google for this site's client ID, isn't expired, and has a verified email;
  then that the email's code is in `content/editors.json`, read fresh from the repository each time (removing someone
  takes effect at once), or that it is `FIRST_ADMIN_EMAIL`.
- **What:** the Worker writes only `content/site.json`, `content/editors.json` and new files in `content/images/`
  (one function makes every commit, and refuses any other path). Only admins can write the editors list, and at
  least one admin must remain (the first admin counts). Content that would break the site (no pages, a malformed list...) is refused.
- **No silent overwrites:** a Save carries the version the editor started from; if someone saved in between, the
  Worker refuses (and GitHub refuses too, if it happens in the instant between check and commit). The editor then
  fetches the latest, merges both editors' changes and saves the result; it asks first only about a spot both changed
  to different values (keep yours, take theirs, or edit the text). Unsaved changes kept in the browser are merged the
  same way when the editor opens.
- **Record:** one commit per Save, message `Edit by <name>: <what changed>`, the name from the editors list (the first
  admin, if not listed, by their Google first name). Image uploads are their own commit.
- **Where from:** only the site's own addresses (and `http://127.0.0.1` on any port, for local testing) may call the Worker.
- **Unsaved work** is kept in the editor's browser until saved, so a reload or an expired sign-in (Google's tokens last
  an hour) loses nothing.
