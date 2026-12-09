# Setting up the site editor

Editors click **Edit site**, sign in with Google and press **Save**. Each Save goes to a small Cloudflare Worker
(`worker/`), which checks who they are and commits the change to this repository; GitHub Pages then publishes it
(a minute or two). Editors never use GitHub, and can only change what's in `content/`:

- `content/site.json` - every page, post, event, schedule entry, rate, the club details and the menu order.
- `content/images/` - images uploaded in the editor (shrunk in the browser to 1600 px on the long side first).
- `content/editors.json` - who may edit, and who is an admin (admins also get the editor's **Editors** tab).

Everything else (`index.html`, `sw.js`, ...) is code, changed only through git as usual.

Setting it up takes four things, about 30 minutes in all: a Google sign-in client, a GitHub App, the Worker on
Cloudflare, and two values pasted into `index.html`. Nothing here costs money (Google Cloud with no paid APIs,
Cloudflare Workers' free plan, a free GitHub App).

**Note:** the repository is public, so `content/editors.json` and the commit messages ("Edit by <email>: ...") show
editors' email addresses to anyone who looks.

## 1. The first admin

Before anything else, put your own Google account's email in `content/editors.json` in place of
`replace-with-your-google-email@example.com` (keep `"admin": true`), commit and push. That's the only time the list is
edited by hand: from then on you add and remove editors in the editor's **Editors** tab.

## 2. Google sign-in (the client ID)

1. Go to <https://console.cloud.google.com/>, create a project (e.g. "INWCC site").
2. **APIs & Services > OAuth consent screen** (also called **Google Auth Platform**): choose **External**, fill in the
   app name ("INWCC site editor") and your email. Only the basic sign-in scopes are used (openid, email, profile),
   so no verification is needed. Under **Audience**, press **Publish app** so any Google account can sign in (in
   "Testing", only listed test users can) - the editors list, not Google, decides who may edit.
3. **Clients > Create client**: type **Web application**. Under **Authorized JavaScript origins** add
   `https://inland-northwest-curling.github.io`. For trying it locally, also add `http://localhost` and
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

## 4. The Worker on Cloudflare

1. Create a free account at <https://dash.cloudflare.com/>. Under **Workers & Pages**, pick your `workers.dev`
   subdomain if asked. Note your **Account ID** (on the Workers & Pages overview, right side).
2. **My Profile > API Tokens > Create Token >** template **Edit Cloudflare Workers** > your account > **Create**.
   Copy the token.
3. On the Mac, in this repository (Node 18 or later; `wrangler` is fetched by npx, nothing is installed in the repo):

   ```sh
   cd worker
   export CLOUDFLARE_API_TOKEN=<the token>
   export CLOUDFLARE_ACCOUNT_ID=<the account ID>
   npx wrangler@4 deploy
   ```

   It prints the Worker's address, e.g. `https://inwcc-site-editor.<subdomain>.workers.dev`.
4. Set the four secrets (each command asks for the value; the key is read from the file):

   ```sh
   npx wrangler@4 secret put GITHUB_APP_ID            # the App ID
   npx wrangler@4 secret put GITHUB_INSTALLATION_ID   # the Installation ID
   npx wrangler@4 secret put GOOGLE_CLIENT_ID         # the Client ID
   npx wrangler@4 secret put GITHUB_APP_PRIVATE_KEY < ~/Downloads/<app-name>.<date>.private-key.pem
   ```

   Then delete the `.pem` file. (Lost or leaked: generate a new key on the app's page, put it again, delete the old one.)
5. Check: `curl -i -H "Origin: https://inland-northwest-curling.github.io" https://inwcc-site-editor.<subdomain>.workers.dev/session`
   answers `401` with `{"error":"signin",...}`. From another origin it answers `403`.

The repository, branch and allowed site are in `worker/wrangler.toml` (`[vars]`); change them there and deploy again
if the site moves (e.g. to a custom domain: set `ALLOWED_ORIGIN`, and add the origin in Google's client too).

## 5. Switch the editor on

In `index.html`, near the top of the script, fill in:

```js
const GOOGLE_CLIENT_ID = "<the Client ID>";
const EDITOR_API = "https://inwcc-site-editor.<subdomain>.workers.dev";
```

Commit and push. Open the site, **Edit site**, sign in: you're in as admin, and the **Editors** tab adds the others.

## How the rules are kept (all in `worker/worker.js`)

- **Who:** every request carries the editor's Google ID token. The Worker checks its RS256 signature against Google's
  published keys, that it was issued by Google for this site's client ID, isn't expired, and has a verified email;
  then that the email is in `content/editors.json`, read fresh from the repository each time (removing someone takes
  effect at once).
- **What:** the Worker writes only `content/site.json`, `content/editors.json` and new files in `content/images/`
  (one function makes every commit, and refuses any other path). Only admins can write the editors list, and at
  least one admin must remain. Content that would break the site (no pages, a malformed list...) is refused.
- **No silent overwrites:** a Save carries the version the editor started from; if someone saved in between, the
  Worker refuses (and GitHub refuses too, if it happens in the instant between check and commit). The editor offers
  to download your changes and load the latest.
- **Record:** one commit per Save, message `Edit by <email>: <what changed>`. Image uploads are their own commit.
- **Where from:** only the Pages site (and `http://127.0.0.1` on any port, for local testing) may call the Worker.
- **Unsaved work** is kept in the editor's browser until saved, so a reload or an expired sign-in (Google's tokens last
  an hour) loses nothing.
