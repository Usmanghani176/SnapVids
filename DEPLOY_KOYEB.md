# Deploying SnagVids Free on Koyeb + Cloudflare (`snagvids.online`)

Total cost: **Only your Hostinger domain (`snagvids.online`)** — Hosting (Koyeb) and DNS/HTTPS (Cloudflare) are **100% Free**.

---

## Step 1: Push Your Code to GitHub
Run these commands inside your project folder:
```bash
git add .
git commit -m "Prepare SnagVids for Koyeb Docker, 4K/subtitles, security, and snagvids.online"
git push origin main
```

---

## Step 2: Deploy Free on Koyeb (Docker)
1. Go to https://app.koyeb.com/ and sign in with your **GitHub** account.
2. Click **Create Web Service** → **GitHub** → select your repository (`SnapVids` / `SnagVids`).
3. Under **Builder**, choose **Dockerfile** (it will automatically detect `Dockerfile` in your repo).
4. Under **Instance**, select the **Free** tier (512 MB RAM, 100 GB/month bandwidth).
5. Under **Ports**, make sure port is **`8000`** (HTTP) and Health check path is **`/health`**.
6. Under **Environment variables**, add:
   - `NODE_ENV` = `production`
   - `PORT` = `8000`
   - `MAX_CONCURRENT_STREAMS` = `3`
   - `TOKEN_SECRET` = *(type any long random string, e.g. 32+ random letters/numbers)*
   - `ALLOWED_ORIGINS` = `https://snagvids.online,https://www.snagvids.online,https://app.snagvids.online`
7. Click **Deploy** and wait ~2–3 minutes until status shows **Healthy**.
8. Test your live Koyeb URL (e.g., `https://your-app.koyeb.app`) with a YouTube link!

---

## Step 3: Connect `snagvids.online` via Cloudflare (Free SSL + Bot Protection)
1. Sign up free at https://dash.cloudflare.com/ and click **Add a domain** → enter `snagvids.online` → choose the **Free** plan.
2. Cloudflare will give you **2 Nameservers** (e.g., `ada.ns.cloudflare.com` and `bob.ns.cloudflare.com`).
3. Log in to **Hostinger hPanel** → **Domains** → `snagvids.online` → **DNS / Nameservers** → click **Change nameservers** → paste Cloudflare's 2 nameservers and save.
4. In **Koyeb** → your service → **Settings → Domains**, click **Add Domain** and enter `snagvids.online` (and optionally `www.snagvids.online` or `app.snagvids.online`). Koyeb will show you a `CNAME` target (e.g. `xxx.cname.koyeb.app`).
5. In **Cloudflare → DNS → Records**, add:
   - Type: `CNAME` | Name: `@` | Target: *(your Koyeb CNAME target)* | Proxy: **Proxied (Orange cloud)**
   - Type: `CNAME` | Name: `www` | Target: *(your Koyeb CNAME target)* | Proxy: **Proxied (Orange cloud)**
6. In **Cloudflare → SSL/TLS**, set encryption mode to **Full (strict)** (or **Full**).
7. Wait 5–15 minutes — `https://snagvids.online/` will be live with free HTTPS!

---

## Step 4: If YouTube Ever Shows a Bot Check on Koyeb
If a video ever falls back to only 2 formats on Koyeb because YouTube flagged the server IP:
1. Open a **fresh incognito browser window** and sign into a **spare (non-personal) Google/YouTube account**.
2. Export your YouTube `cookies.txt` using a browser extension like *Get cookies.txt LOCALLY*, then close the incognito window (do not log out).
3. Base64-encode the file contents (or paste the raw text) into Koyeb → **Settings → Environment variables**:
   - Name: `YT_COOKIES`
   - Value: *(your cookies text or base64 string)*
4. Click **Redeploy** — `yt-dlp` will immediately use the cookies and unlock all `4K`–`144p`, audio, and subtitle formats.

---

## Step 5: Adding Your Ad Network Code Later
1. Open `public/index.html` and search for `ad-slot-top` and `ad-slot-mid`.
2. Paste your Adsterra / Monetag banner code inside those `<div>` containers (they stay invisible while empty and automatically appear once you paste ad code).
3. If your ad network gives you a verification `<meta>` tag, paste it inside `<head>` in `public/index.html`. If it gives you an `ads.txt` file, save it as `public/ads.txt`.
4. Commit and push to GitHub — Koyeb auto-redeploys in ~1 minute.
