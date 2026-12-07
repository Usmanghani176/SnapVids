const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const ffmpegStaticPath = require('ffmpeg-static');
const btch = require('btch-downloader');

let Innertube = null;
try {
  ({ Innertube } = require('youtubei.js'));
} catch {
  Innertube = null;
}

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const IS_VERCEL = !!process.env.VERCEL;
const MAX_CONCURRENT_STREAMS = Math.max(1, parseInt(process.env.MAX_CONCURRENT_STREAMS, 10) || 3);

// Ephemeral or env-configured secret for signing server-issued direct download tokens
const TOKEN_SECRET =
  process.env.TOKEN_SECRET ||
  crypto.createHash('sha256').update(`snagvids:${process.env.VERCEL_URL || process.env.KOYEB_PUBLIC_DOMAIN || __dirname}`).digest('hex');

// Trust reverse proxies (Cloudflare / Koyeb / Nginx) for accurate client IPs
app.set('trust proxy', 1);

// Global crash shields so an unexpected socket reset never stops the Node server
process.on('uncaughtException', (err) => {
  console.error('[CrashShield] Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[CrashShield] Unhandled Rejection:', reason);
});

// Basic security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// Origin-restricted CORS (allows same-origin, configured domains, Koyeb domain, and localhost)
const DEFAULT_ALLOWED_ORIGINS = [
  'https://snagvids.online',
  'https://www.snagvids.online',
  'https://app.snagvids.online',
  'https://snap-vids.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:8000',
  'http://127.0.0.1:8000'
];

const ENV_ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

if (process.env.KOYEB_PUBLIC_DOMAIN) {
  ENV_ALLOWED_ORIGINS.push(`https://${process.env.KOYEB_PUBLIC_DOMAIN.trim()}`);
}

const ALLOWED_ORIGIN_SET = new Set([...DEFAULT_ALLOWED_ORIGINS, ...ENV_ALLOWED_ORIGINS]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) return next();

  const normalizedOrigin = origin.replace(/\/+$/, '');
  let sameHost = false;
  try {
    const parsedOrigin = new URL(normalizedOrigin);
    const reqHost = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (reqHost && parsedOrigin.host.toLowerCase() === reqHost) {
      sameHost = true;
    }
  } catch {}

  if (sameHost || ALLOWED_ORIGIN_SET.has(normalizedOrigin)) {
    return cors({ origin: normalizedOrigin, methods: ['GET', 'POST', 'OPTIONS'] })(req, res, next);
  }

  return res.status(403).json({ error: 'Origin not allowed.' });
});

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0
}));

// Lightweight per-IP sliding-window rate limiter (zero extra dependencies)
const rateBuckets = new Map();

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp && typeof cfIp === 'string') return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff && typeof xff === 'string') return xff.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter({ name, windowMs, max }) {
  return (req, res, next) => {
    const ip = getClientIp(req);
    const key = `${name}:${ip}`;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      const retrySec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: `Too many requests. Please wait ${retrySec} seconds and try again.`
      });
    }
    next();
  };
}

const infoLimiter = createRateLimiter({ name: 'info', windowMs: 60 * 1000, max: 25 });
const downloadLimiter = createRateLimiter({ name: 'download', windowMs: 60 * 1000, max: 15 });
const thumbLimiter = createRateLimiter({ name: 'thumb', windowMs: 60 * 1000, max: 90 });

// Writable directory setup (/tmp on Vercel serverless, project root / /tmp elsewhere)
const BASE_WRITABLE_DIR = IS_VERCEL ? '/tmp' : __dirname;
const BIN_DIR = path.join(BASE_WRITABLE_DIR, 'bin');

function detectSystemBinary(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const SYSTEM_YT_DLP = detectSystemBinary([
  process.env.YT_DLP_PATH,
  process.platform !== 'win32' ? '/usr/local/bin/yt-dlp' : null,
  process.platform !== 'win32' ? '/usr/bin/yt-dlp' : null
]);

const YT_DLP_PATH = SYSTEM_YT_DLP || path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

const FFMPEG_PATH = detectSystemBinary([
  process.env.FFMPEG_PATH,
  process.platform !== 'win32' ? '/usr/bin/ffmpeg' : null,
  process.platform !== 'win32' ? '/usr/local/bin/ffmpeg' : null,
  ffmpegStaticPath
]);

if (!SYSTEM_YT_DLP && !fs.existsSync(BIN_DIR)) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
}

let isBinaryReady = Boolean(SYSTEM_YT_DLP || IS_VERCEL);
let binaryDownloadPromise = null;

// Optional YouTube cookies support (env YT_COOKIES_FILE or YT_COOKIES raw/base64)
let cachedCookiesFile = null;
let cachedCookiesSource = '';

function resolveCookiesFile() {
  if (process.env.YT_COOKIES_FILE && fs.existsSync(process.env.YT_COOKIES_FILE)) {
    return process.env.YT_COOKIES_FILE;
  }

  const rawEnv = (process.env.YT_COOKIES || '').trim();
  if (!rawEnv) return null;

  if (cachedCookiesFile && cachedCookiesSource === rawEnv && fs.existsSync(cachedCookiesFile)) {
    return cachedCookiesFile;
  }

  let cookieText = rawEnv;
  if (!rawEnv.includes('\t') && !rawEnv.includes('# Netscape')) {
    try {
      const decoded = Buffer.from(rawEnv, 'base64').toString('utf8');
      if (decoded.includes('\t') || decoded.includes('youtube.com')) {
        cookieText = decoded;
      }
    } catch {}
  }

  const targetDir = process.platform !== 'win32' ? '/tmp' : BASE_WRITABLE_DIR;
  const cookiePath = path.join(targetDir, 'snagvids-yt-cookies.txt');
  try {
    fs.writeFileSync(cookiePath, cookieText, { encoding: 'utf8', mode: 0o600 });
    cachedCookiesFile = cookiePath;
    cachedCookiesSource = rawEnv;
    return cookiePath;
  } catch (err) {
    console.error('[Cookies] Could not write cookies file:', err.message);
    return null;
  }
}

// Caches and live stream state
const infoCache = new Map();       // normalizedUrl -> { timestamp, data, formatMap, streamsReady }
const pendingYtDlpMap = new Map(); // normalizedUrl -> Promise<{ data, formatMap }>
const streamTickets = new Map();   // ticketId -> stream session
const INFO_CACHE_TTL_MS = 10 * 60 * 1000;
const TICKET_TTL_MS = 15 * 60 * 1000;
const DIRECT_TOKEN_TTL_MS = 30 * 60 * 1000;
const RANGE_CHUNK_INITIAL = 256 * 1024;       // 256 KB fast-start so FFmpeg reads headers immediately
const RANGE_CHUNK_RAMP = 1024 * 1024;         // 1 MB second chunk
const RANGE_CHUNK_SIZE = 4 * 1024 * 1024;     // 4 MB steady-state chunks avoid YouTube throttling

// Persistent Keep-Alive agents eliminate repeated TCP/TLS handshakes across Range chunks
const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 });

const YT_DLP_CACHE_DIR = path.join(process.platform !== 'win32' ? '/tmp' : BIN_DIR, 'yt-dlp-cache');
if (!fs.existsSync(YT_DLP_CACHE_DIR)) {
  try { fs.mkdirSync(YT_DLP_CACHE_DIR, { recursive: true }); } catch {}
}

const YT_EXTRACTOR_PROFILES = [
  'youtube:player_client=web_safari,visionos;player_js_variant=main;skip=hls,translated_subs',
  'youtube:player_client=web_safari,visionos;player_js_variant=main;skip=translated_subs',
  'youtube:player_client=tv,android_vr,web_safari;skip=translated_subs'
];

// Pre-warmed singleton Innertube client for sub-second video analysis (~250-500ms)
let innertubeClientPromise = null;

// On Vercel/AWS serverless, YouTube bot-blocks yt-dlp almost always. Skip it there (saves ~20s of
// binary download + blocked request) unless cookies/proxy are configured or FORCE_YTDLP=1.
const YTDLP_ENABLED = !IS_VERCEL ||
  Boolean(process.env.YT_COOKIES || process.env.YT_COOKIES_FILE || process.env.YT_PROXY) ||
  process.env.FORCE_YTDLP === '1';

const FRIENDLY_BLOCK_MSG = 'YouTube is temporarily limiting our server for this video. Please try again in a minute, or try another video.';

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label || 'Operation'} timed out`)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// Codec labels so users know which files play natively on Mac QuickTime / iPhone (H.264) vs AV1/VP9
function describeVideoCodec(codecStr) {
  const c = (codecStr || '').toLowerCase();
  const note = '4K/2K on YouTube only comes in AV1/VP9: plays in Chrome & VLC. For Mac QuickTime or iPhone Photos, choose 1080p or lower (H.264).';
  if (c.includes('av01')) return { suffix: ' (AV1)', compatNote: note };
  if (c.includes('vp9') || c.includes('vp09')) return { suffix: ' (VP9)', compatNote: note };
  return { suffix: '', compatNote: null };
}

function getInnertubeClient() {
  if (!Innertube) return Promise.resolve(null);
  if (!innertubeClientPromise) {
    innertubeClientPromise = Innertube.create({ generate_session_locally: true })
      .catch((err) => {
        console.error('[Innertube] Init failed:', err.message);
        innertubeClientPromise = null;
        return null;
      });
  }
  return innertubeClientPromise;
}

// Start warming Innertube at server boot (non-blocking)
if (!IS_VERCEL && Innertube) {
  getInnertubeClient().catch(() => {});
}

// Security helpers: block SSRF against localhost / private IPs
function isPrivateOrLocalHost(hostname) {
  const host = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipVersion === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLocalHost(host.slice(7));
    }
  }
  return false;
}

const ALLOWED_THUMB_DOMAINS = [
  'ytimg.com',
  'ggpht.com',
  'googleusercontent.com',
  'youtube.com'
];

function isAllowedThumbnailUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrLocalHost(host)) return false;
    return ALLOWED_THUMB_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function isSafePublicMediaUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

// HMAC-signed tokens so /api/proxy-download only proxies server-issued media URLs
function signDirectUrl(urlStr) {
  const payload = JSON.stringify({
    u: urlStr,
    exp: Date.now() + DIRECT_TOKEN_TTL_MS
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyDirectToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.u !== 'string' || !parsed.exp || Date.now() > parsed.exp) {
      return null;
    }
    if (!isSafePublicMediaUrl(parsed.u)) return null;
    return parsed.u;
  } catch {
    return null;
  }
}

// Extract & normalize YouTube URL from raw input or mobile share text
function normalizeYouTubeUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  let str = rawInput.trim();

  const urlMatch = str.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    str = urlMatch[0];
  } else if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(str)) {
    str = 'https://' + str;
  }

  try {
    const parsed = new URL(str);
    const host = parsed.hostname.toLowerCase();
    const isYt =
      host === 'www.youtube.com' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtu.be';

    return isYt ? parsed.href : null;
  } catch {
    return null;
  }
}

function extractYouTubeVideoId(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    const vParam = parsed.searchParams.get('v');
    if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;

    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(segs[0])) {
      return /^[A-Za-z0-9_-]{11}$/.test(segs[1]) ? segs[1] : null;
    }
    return null;
  } catch {
    return null;
  }
}

// Sanitize filename safely for OS and RFC-5987 Content-Disposition headers
function sanitizeFilename(name) {
  return (name || 'youtube_video')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'youtube_video';
}

function buildContentDisposition(title, ext) {
  const cleanTitle = sanitizeFilename(title);
  const asciiTitle = cleanTitle.replace(/[^\x20-\x7E]/g, '').replace(/["\\]/g, '').trim() || 'youtube_video';
  const fileExt = (ext || 'mp4').replace(/[^a-z0-9]/gi, '') || 'mp4';
  const encodedFullFile = encodeURIComponent(`${cleanTitle}.${fileExt}`);
  return `attachment; filename="${asciiTitle}.${fileExt}"; filename*=UTF-8''${encodedFullFile}`;
}

function getActiveStreamCount() {
  let count = 0;
  for (const ticket of streamTickets.values()) {
    if (ticket.status === 'streaming') count += 1;
  }
  return count;
}

// Periodic cleanup for stale cache entries, rate buckets, and finished stream tickets
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of infoCache.entries()) {
    if (now - entry.timestamp > INFO_CACHE_TTL_MS) infoCache.delete(key);
  }
  for (const [id, ticket] of streamTickets.entries()) {
    if (ticket.status !== 'streaming' && now - ticket.createdAt > TICKET_TTL_MS) {
      streamTickets.delete(id);
    }
  }
  for (const [key, bucket] of rateBuckets.entries()) {
    if (now > bucket.resetAt) rateBuckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

// Atomic binary downloader for yt-dlp (only used when not pre-installed via Docker/system)
function downloadFileAtomic(url, dest) {
  const tempDest = `${dest}.downloading_${Date.now()}`;
  return new Promise((resolve, reject) => {
    const request = (currentUrl) => {
      https.get(currentUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return request(res.headers.location);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Failed to download binary (HTTP ${res.statusCode})`));
        }
        const file = fs.createWriteStream(tempDest, { mode: 0o755 });
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => {
            try {
              if (process.platform !== 'win32') fs.chmodSync(tempDest, 0o755);
              if (fs.existsSync(dest)) {
                try { fs.unlinkSync(dest); } catch {}
              }
              fs.renameSync(tempDest, dest);
              if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
              resolve();
            } catch (err) {
              reject(err);
            }
          });
        });
      }).on('error', (err) => {
        if (fs.existsSync(tempDest)) {
          try { fs.unlinkSync(tempDest); } catch {}
        }
        reject(err);
      });
    };
    request(url);
  });
}

// Ensure yt-dlp engine exists
async function ensureYtDlp() {
  if (SYSTEM_YT_DLP && fs.existsSync(SYSTEM_YT_DLP)) {
    isBinaryReady = true;
    return SYSTEM_YT_DLP;
  }

  if (fs.existsSync(YT_DLP_PATH)) {
    try {
      const stats = fs.statSync(YT_DLP_PATH);
      // Standalone binaries (yt-dlp.exe, yt-dlp_linux, yt-dlp_macos) are > 5 MB;
      // this also auto-replaces any smaller python3-dependent zipapp left in /tmp on Vercel.
      if (stats.size > 5000000) {
        if (process.platform !== 'win32') {
          try { fs.chmodSync(YT_DLP_PATH, 0o755); } catch {}
        }
        if (FFMPEG_PATH && process.platform !== 'win32' && fs.existsSync(FFMPEG_PATH)) {
          try { fs.chmodSync(FFMPEG_PATH, 0o755); } catch {}
        }
        isBinaryReady = true;
        return YT_DLP_PATH;
      }
    } catch {}
  }

  if (binaryDownloadPromise) return binaryDownloadPromise;

  const downloadUrl = process.platform === 'win32'
    ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
    : (process.platform === 'darwin'
      ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'
      : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux');

  console.log('Downloading latest yt-dlp engine...');
  binaryDownloadPromise = downloadFileAtomic(downloadUrl, YT_DLP_PATH)
    .then(() => {
      console.log('yt-dlp engine ready!');
      isBinaryReady = true;
      binaryDownloadPromise = null;
      return YT_DLP_PATH;
    })
    .catch((err) => {
      binaryDownloadPromise = null;
      console.error('Error downloading yt-dlp:', err);
      throw err;
    });

  return binaryDownloadPromise;
}

if (!IS_VERCEL && !SYSTEM_YT_DLP) {
  ensureYtDlp().catch(() => {});
}

function parseQueryParam(urlStr, paramName) {
  try {
    const decoded = decodeURIComponent(urlStr);
    const match = decoded.match(new RegExp(`[?&]${paramName}=([0-9.]+)`));
    return match ? parseFloat(match[1]) : null;
  } catch {
    return null;
  }
}

// Fetch real YouTube metadata via pre-warmed youtubei.js singleton
async function fetchYoutubeiBasicMeta(videoId) {
  if (!Innertube || !videoId) return null;
  try {
    const yt = await getInnertubeClient();
    if (yt) {
      const info = await yt.getBasicInfo(videoId);
      const bi = info?.basic_info;
      if (bi && (bi.title || bi.duration)) {
        const thumbs = Array.isArray(bi.thumbnail) ? bi.thumbnail : [];
        return {
          title: bi.title || '',
          author: bi.author || bi.channel?.name || '',
          description: bi.short_description || '',
          duration: Number(bi.duration) || 0,
          view_count: Number(bi.view_count) || null,
          like_count: Number(bi.like_count) || null,
          thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : ''
        };
      }
    }
  } catch {}
  return null;
}

// Fast sub-second video analysis using pre-warmed Innertube (returns full quality list immediately)
async function fetchFastInnertubeAnalysis(videoId, normalizedUrl) {
  if (!Innertube || !videoId) return null;
  const yt = await getInnertubeClient();
  if (!yt) return null;

  const info = await yt.getBasicInfo(videoId);
  const bi = info?.basic_info;
  if (!bi || !bi.title) return null;

  if (bi.is_live) {
    const liveErr = new Error('Active live streams cannot be downloaded while live. Please try again after the stream finishes.');
    liveErr.statusCode = 400;
    throw liveErr;
  }

  const sd = info?.streaming_data || {};
  const allFormats = [...(sd.formats || []), ...(sd.adaptive_formats || [])];
  if (!allFormats.length) return null;

  const duration = Number(bi.duration) || 0;

  // Audio byte sizes
  const a140 = allFormats.find((f) => f.itag === 140) ||
               allFormats.find((f) => f.has_audio && !f.has_video && f.mime_type && f.mime_type.includes('mp4'));
  const a48 = allFormats.find((f) => f.itag === 139 || f.itag === 249) ||
              allFormats.find((f) => f.has_audio && !f.has_video && f.bitrate && f.bitrate <= 70000) ||
              a140;

  const audioBytes140 = Number(a140?.content_length) || (duration ? Math.round((128 * 1000 / 8) * duration) : 0);
  const audioBytes48 = Number(a48?.content_length) || (duration ? Math.round((48 * 1000 / 8) * duration) : 0);
  const mp3Bytes = duration ? Math.round((140 * 1000 / 8) * duration) : 0;

  const videoFormats = allFormats.filter((f) => f.has_video && (f.height || f.width));

  const standardRes = [
    { h: 2160, tag: '4K',  badge: 'Needs processing', defBitrate: 12000 },
    { h: 1440, tag: '2K',  badge: 'Needs processing', defBitrate: 6500 },
    { h: 1080, tag: 'FHD', badge: 'Needs processing', defBitrate: 2350 },
    { h: 720,  tag: 'HD',  badge: 'HD',               defBitrate: 850 },
    { h: 480,  tag: 'SD',  badge: 'Needs processing', defBitrate: 450 },
    { h: 360,  tag: 'SD',  badge: 'SD',               defBitrate: 280 },
    { h: 240,  tag: 'SD',  badge: 'Needs processing', defBitrate: 150 },
    { h: 144,  tag: 'SD',  badge: 'Needs processing', defBitrate: 70 }
  ];

  const options = [];
  const formatMap = new Map();

  for (const item of standardRes) {
    const candidates = videoFormats.filter((vf) => {
      const normalizedRes = vf.width && vf.height ? Math.min(vf.width, vf.height) : vf.height;
      return normalizedRes === item.h;
    });
    if (!candidates.length) continue;

    const chosen =
      candidates.find((c) => c.mime_type && c.mime_type.includes('video/mp4') && c.mime_type.includes('avc1') && c.content_length) ||
      candidates.find((c) => c.mime_type && c.mime_type.includes('video/mp4') && c.content_length) ||
      candidates.find((c) => c.mime_type && c.mime_type.includes('video/mp4')) ||
      candidates[0];

    const vSize = Number(chosen?.content_length) || (duration ? Math.round((item.defBitrate * 1000 / 8) * duration) : 0);
    const hasAudioEmbedded = Boolean(chosen && chosen.has_audio);
    const totalSize = hasAudioEmbedded ? vSize : (vSize + audioBytes140);
    const codecInfo = describeVideoCodec(chosen?.mime_type);

    options.push({
      id: `height_${item.h}`,
      group: 'video',
      label: `${item.h}p · MP4${codecInfo.suffix}`,
      compatNote: codecInfo.compatNote,
      quality: `${item.h}p`,
      resolutionTag: item.tag,
      ext: 'mp4',
      type: 'video',
      filesize: totalSize,
      badge: hasAudioEmbedded ? item.tag : item.badge,
      directToken: null
    });
  }

  if (options.length === 0) return null;

  if (a140) {
    options.push({
      id: 'audio_m4a_128',
      group: 'audio',
      label: 'M4A · 128 kbps',
      quality: '128 kbps',
      resolutionTag: 'M4A',
      ext: 'm4a',
      type: 'audio',
      filesize: audioBytes140,
      badge: 'Audio',
      directToken: null
    });
  }
  if (a48) {
    options.push({
      id: 'audio_m4a_48',
      group: 'audio',
      label: 'M4A · 48 kbps',
      quality: '48 kbps',
      resolutionTag: 'M4A',
      ext: 'm4a',
      type: 'audio',
      filesize: audioBytes48,
      badge: 'Audio',
      directToken: null
    });
  }
  if (a140 || a48) {
    options.push({
      id: 'best_audio',
      group: 'audio',
      label: 'MP3 · VBR',
      quality: 'VBR',
      resolutionTag: 'MP3',
      ext: 'mp3',
      type: 'audio',
      filesize: mp3Bytes,
      badge: 'Audio',
      directToken: null
    });
  }

  // Instant caption tracks directly from Innertube (downloadable right away without waiting for yt-dlp!)
  const captionTracks = Array.isArray(info?.captions?.caption_tracks) ? info.captions.caption_tracks : [];
  for (const cap of captionTracks.slice(0, 10)) {
    const baseUrl = cap?.base_url;
    const code = cap?.language_code;
    if (!baseUrl || !code || !isSafePublicMediaUrl(baseUrl)) continue;
    const subId = `sub_${code.replace(/[^a-z0-9_-]/gi, '_')}`;
    const rawName = cap?.name?.text || cap?.name?.toString?.() || SUBTITLE_LANGUAGE_NAMES[code] || code.toUpperCase();
    const vttUrl = baseUrl.includes('fmt=') ? baseUrl : `${baseUrl}&fmt=vtt`;

    options.push({
      id: subId,
      group: 'subtitle',
      label: `${rawName} · SRT`,
      quality: code.toUpperCase(),
      resolutionTag: 'SRT',
      ext: 'srt',
      type: 'subtitle',
      filesize: 0,
      badge: 'Subtitle',
      directToken: null
    });

    formatMap.set(subId, {
      mode: 'subtitle',
      ext: 'srt',
      mimeType: 'application/x-subrip; charset=utf-8',
      expectedBytes: 0,
      subtitle: {
        url: vttUrl,
        sourceExt: 'vtt',
        lang: code
      }
    });
  }

  const thumbs = Array.isArray(bi.thumbnail) ? bi.thumbnail : [];
  const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const data = {
    title: bi.title || 'YouTube Video',
    uploader: bi.author || bi.channel?.name || 'YouTube Creator',
    channel: bi.author || bi.channel?.name || 'YouTube Creator',
    description: bi.short_description || '',
    duration,
    duration_string: '',
    thumbnail: bestThumb,
    webpage_url: normalizedUrl,
    platform: 'youtube',
    extractor: 'YouTube',
    view_count: Number(bi.view_count) || null,
    like_count: Number(bi.like_count) || null,
    comment_count: null,
    isServerless: IS_VERCEL,
    fallbackMode: false,
    fastAnalyzed: true,
    options
  };

  return { data, formatMap };
}

// Deduplicated background yt-dlp stream resolver so stream URLs are already warm when user clicks Download
function warmYtDlpStreams(normalizedUrl) {
  if (!YTDLP_ENABLED) {
    return Promise.reject(new Error(FRIENDLY_BLOCK_MSG));
  }

  const existing = infoCache.get(normalizedUrl);
  if (existing && existing.streamsReady && Date.now() - existing.timestamp < INFO_CACHE_TTL_MS) {
    return Promise.resolve(existing);
  }

  if (pendingYtDlpMap.has(normalizedUrl)) {
    return pendingYtDlpMap.get(normalizedUrl);
  }

  const p = runYtDlpJson(normalizedUrl)
    .then((info) => {
      if (info.is_live) {
        const liveErr = new Error('Active live streams cannot be downloaded.');
        liveErr.statusCode = 400;
        throw liveErr;
      }
      const built = buildOptionsAndStreams(info, normalizedUrl);
      const entry = {
        timestamp: Date.now(),
        data: built.data,
        formatMap: built.formatMap,
        streamsReady: true
      };
      infoCache.set(normalizedUrl, entry);
      return entry;
    })
    .finally(() => {
      pendingYtDlpMap.delete(normalizedUrl);
    });

  pendingYtDlpMap.set(normalizedUrl, p);
  return p;
}

// Probe remote file size quickly (with short timeout)
function probeRemoteByteLength(targetUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!isSafePublicMediaUrl(targetUrl)) return resolve(0);
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val || 0);
      }
    };

    const timer = setTimeout(() => done(0), timeoutMs);

    const check = (currentUrl, depth = 0) => {
      if (depth > 5 || !isSafePublicMediaUrl(currentUrl)) {
        clearTimeout(timer);
        return done(0);
      }
      try {
        const parsed = new URL(currentUrl);
        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.get(currentUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Range': 'bytes=0-0'
          }
        }, (res) => {
          res.resume();
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const nextUrl = new URL(res.headers.location, currentUrl).href;
            return check(nextUrl, depth + 1);
          }
          clearTimeout(timer);
          const cr = res.headers['content-range'];
          if (cr) {
            const m = cr.match(/\/(\d+)$/);
            if (m) return done(parseInt(m[1], 10));
          }
          const cl = res.headers['content-length'];
          done(cl ? parseInt(cl, 10) : 0);
        });
        req.on('error', () => {
          clearTimeout(timer);
          done(0);
        });
      } catch {
        clearTimeout(timer);
        done(0);
      }
    };

    check(targetUrl);
  });
}

// Cloud fallback extractor (used only if yt-dlp encounters datacenter IP blocks)
async function fetchCloudYouTubeInfo(url) {
  const videoId = extractYouTubeVideoId(url);
  const [yt, meta] = await Promise.all([
    withTimeout(btch.youtube(url), 20000, 'Cloud extractor'),
    withTimeout(fetchYoutubeiBasicMeta(videoId), 7000, 'Metadata').catch(() => null)
  ]);

  if (!yt || (!yt.mp4 && !yt.mp3)) {
    throw new Error('Could not extract YouTube streams from cloud extractor.');
  }

  const rawDur = parseQueryParam(yt.mp4 || yt.mp3 || '', 'dur');
  const dur = (meta && meta.duration) || (rawDur ? Math.round(rawDur) : 0);

  const [probedMp4Size, probedMp3Size] = await Promise.all([
    yt.mp4 ? probeRemoteByteLength(yt.mp4) : Promise.resolve(0),
    yt.mp3 ? probeRemoteByteLength(yt.mp3) : Promise.resolve(0)
  ]);

  const fallbackVideoSize = dur > 0 ? Math.round(((850 + 128) * 1000 / 8) * dur) : 0;
  const fallbackAudioSize = dur > 0 ? Math.round((140 * 1000 / 8) * dur) : 0;

  const options = [];
  if (yt.mp4 && isSafePublicMediaUrl(yt.mp4)) {
    options.push({
      id: 'cloud_mp4',
      group: 'video',
      label: 'MP4 · Best available',
      quality: 'MP4',
      resolutionTag: 'Direct',
      ext: 'mp4',
      type: 'video',
      filesize: probedMp4Size || fallbackVideoSize,
      badge: 'Direct',
      directToken: signDirectUrl(yt.mp4)
    });
  }
  if (yt.mp3 && isSafePublicMediaUrl(yt.mp3)) {
    options.push({
      id: 'cloud_audio',
      group: 'audio',
      label: 'MP3 · Audio',
      quality: 'Audio',
      resolutionTag: 'MP3',
      ext: 'mp3',
      type: 'audio',
      filesize: probedMp3Size || fallbackAudioSize,
      badge: 'Audio',
      directToken: signDirectUrl(yt.mp3)
    });
  }

  return {
    title: (meta && meta.title) || yt.title || 'YouTube Video',
    uploader: (meta && meta.author) || yt.author || 'YouTube Channel',
    channel: (meta && meta.author) || yt.author || 'YouTube Channel',
    description: (meta && meta.description) || yt.description || '',
    duration: dur,
    duration_string: '',
    thumbnail: (meta && meta.thumbnail) || yt.thumbnail || '',
    webpage_url: url,
    platform: 'youtube',
    extractor: 'YouTube',
    view_count: (meta && meta.view_count) || null,
    like_count: (meta && meta.like_count) || null,
    comment_count: null,
    isServerless: IS_VERCEL,
    fallbackMode: true,
    options
  };
}

// Run yt-dlp for a specific extractor profile
function spawnYtDlpJson(url, extractorArgs) {
  return new Promise(async (resolve, reject) => {
    let ytDlpBin;
    try {
      ytDlpBin = await ensureYtDlp();
    } catch {
      return reject(new Error('Downloader engine is initializing. Please try again in a moment.'));
    }

    const args = [
      '--js-runtimes', 'node',
      '--cache-dir', YT_DLP_CACHE_DIR,
      '--extractor-args', extractorArgs,
      '--dump-single-json',
      '--no-warnings',
      '--no-playlist',
      '--no-check-certificates',
      '--geo-bypass'
    ];

    const cookiesPath = resolveCookiesFile();
    if (cookiesPath) {
      args.push('--cookies', cookiesPath);
    }

    if (process.env.YT_PROXY) {
      args.push('--proxy', process.env.YT_PROXY.trim());
    }

    if (FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)) {
      args.unshift('--ffmpeg-location', FFMPEG_PATH);
    }

    args.push(url);

    const proc = spawn(ytDlpBin, args);
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch {}
    }, 35000);

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('close', (code) => {
      clearTimeout(killTimer);
      if (timedOut) {
        return reject(new Error('YouTube metadata request timed out. Please try again.'));
      }
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim() || 'Could not fetch YouTube video details. Make sure the video is public and valid.'));
      }
      try {
        const info = JSON.parse(stdout);
        if (!info || typeof info !== 'object') {
          return reject(new Error('YouTube blocked this request from the server. Please try again.'));
        }
        resolve(info);
      } catch {
        reject(new Error('Failed to parse YouTube video information.'));
      }
    });

    proc.on('error', (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
  });
}

// Run yt-dlp with multi-client fallback chain
async function runYtDlpJson(url) {
  let lastErr = null;
  const profiles = IS_VERCEL ? YT_EXTRACTOR_PROFILES.slice(0, 1) : YT_EXTRACTOR_PROFILES;
  for (const profile of profiles) {
    try {
      const info = await spawnYtDlpJson(url, profile);
      if (info && Array.isArray(info.formats) && info.formats.length > 0) {
        return info;
      }
      lastErr = new Error('No downloadable formats found for this video.');
    } catch (err) {
      lastErr = err;
      const msg = (err && err.message) || '';
      if (/Private video|Video unavailable|This video is unavailable|members-only|account associated/i.test(msg)) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('Could not fetch YouTube video details.');
}

// Fetch a byte range [start, end] from YouTube CDN with automatic retry and abort support
function fetchHttpRangeChunk(targetUrl, headers, start, end, signal, attempt = 0) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Aborted'));
    if (!isSafePublicMediaUrl(targetUrl)) return reject(new Error('Invalid stream URL'));

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return reject(new Error('Invalid stream URL'));
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const agent = parsed.protocol === 'https:' ? keepAliveHttpsAgent : keepAliveHttpAgent;
    const reqHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      ...(headers || {}),
      'Range': `bytes=${start}-${end}`
    };

    const req = client.get(targetUrl, { headers: reqHeaders, agent }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).href;
        return fetchHttpRangeChunk(nextUrl, headers, start, end, signal, attempt).then(resolve, reject);
      }

      if (res.statusCode >= 400) {
        res.resume();
        if (attempt < 4 && (!signal || !signal.aborted)) {
          return setTimeout(() => {
            fetchHttpRangeChunk(targetUrl, headers, start, end, signal, attempt + 1).then(resolve, reject);
          }, 300);
        }
        return reject(new Error(`Upstream CDN returned HTTP ${res.statusCode}`));
      }

      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', (err) => {
        if (attempt < 4 && (!signal || !signal.aborted)) {
          return setTimeout(() => {
            fetchHttpRangeChunk(targetUrl, headers, start, end, signal, attempt + 1).then(resolve, reject);
          }, 300);
        }
        reject(err);
      });
    });

    if (signal) {
      signal.onAbort.push(() => {
        try { req.destroy(); } catch {}
      });
    }

    req.on('error', (err) => {
      if (attempt < 4 && (!signal || !signal.aborted)) {
        return setTimeout(() => {
          fetchHttpRangeChunk(targetUrl, headers, start, end, signal, attempt + 1).then(resolve, reject);
        }, 300);
      }
      reject(err);
    });
  });
}

// Resolve exact byte length of an HTTPS stream if not explicitly reported by yt-dlp
async function resolveStreamByteLength(streamObj) {
  if (streamObj.size && streamObj.size > 0) return streamObj.size;
  const clen = parseQueryParam(streamObj.url, 'clen');
  if (clen && clen > 0) return clen;

  return new Promise((resolve) => {
    try {
      if (!isSafePublicMediaUrl(streamObj.url)) return resolve(0);
      const parsed = new URL(streamObj.url);
      const client = parsed.protocol === 'https:' ? https : http;
      const agent = parsed.protocol === 'https:' ? keepAliveHttpsAgent : keepAliveHttpAgent;
      let settled = false;
      const finish = (val) => {
        if (!settled) {
          settled = true;
          resolve(val || 0);
        }
      };
      const timer = setTimeout(() => finish(0), 2500);
      const req = client.get(streamObj.url, {
        headers: { ...(streamObj.headers || {}), 'Range': 'bytes=0-0' },
        agent
      }, (res) => {
        clearTimeout(timer);
        res.resume();
        const cr = res.headers['content-range'];
        if (cr) {
          const m = cr.match(/\/(\d+)$/);
          if (m) return finish(parseInt(m[1], 10));
        }
        const cl = res.headers['content-length'];
        finish(cl ? parseInt(cl, 10) : 0);
      });
      req.on('error', () => {
        clearTimeout(timer);
        finish(0);
      });
    } catch {
      resolve(0);
    }
  });
}

// Stream a byte range from YouTube using fast-start adaptive chunks (256KB -> 1MB -> 4MB) with lookahead prefetch
async function streamRangeWithPrefetch(streamObj, start, end, res, signal, onBytesWritten) {
  let pos = start;
  let chunkIndex = 0;

  const chunkSizeFor = (idx, remaining) => {
    if (remaining <= RANGE_CHUNK_INITIAL) return remaining;
    if (idx === 0) return RANGE_CHUNK_INITIAL;
    if (idx === 1) return RANGE_CHUNK_RAMP;
    return RANGE_CHUNK_SIZE;
  };

  const firstSize = chunkSizeFor(0, end - pos + 1);
  const firstEnd = Math.min(end, pos + firstSize - 1);
  let pendingPromise = pos <= end
    ? fetchHttpRangeChunk(streamObj.url, streamObj.headers, pos, firstEnd, signal)
    : null;
  let curEnd = firstEnd;

  while (pendingPromise && !signal.aborted) {
    const nextStart = curEnd + 1;
    const nextIdx = chunkIndex + 1;

    let nextPromise = null;
    let nextEnd = curEnd;
    if (nextStart <= end && !signal.aborted) {
      const nextSize = chunkSizeFor(nextIdx, end - nextStart + 1);
      nextEnd = Math.min(end, nextStart + nextSize - 1);
      nextPromise = fetchHttpRangeChunk(streamObj.url, streamObj.headers, nextStart, nextEnd, signal);
    }

    const buf = await pendingPromise;
    if (signal.aborted || res.destroyed || res.writableEnded) break;

    const ok = res.write(buf);
    if (onBytesWritten) onBytesWritten(buf.length);
    if (!ok) {
      await new Promise((r) => res.once('drain', r));
    }

    if (buf.length === 0) break;
    pos = nextStart;
    curEnd = nextEnd;
    chunkIndex = nextIdx;
    pendingPromise = nextPromise;
  }
}

// Create an ephemeral local HTTP Range-Bridge server for FFmpeg live muxing
function createLocalRangeBridge(streamMap) {
  const bridge = http.createServer(async (req, res) => {
    const key = req.url.includes('audio') ? 'audio' : 'video';
    const st = streamMap[key];
    if (!st || !st.url || !st.size) {
      res.writeHead(404);
      return res.end('Stream not found');
    }

    const rangeHdr = req.headers.range;
    let start = 0;
    let end = st.size - 1;

    if (rangeHdr) {
      const m = rangeHdr.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        start = parseInt(m[1], 10);
        if (m[2]) end = Math.min(st.size - 1, parseInt(m[2], 10));
      }
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': (end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Accept-Ranges': 'bytes'
      });
    } else {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Accept-Ranges': 'bytes'
      });
    }

    const signal = { aborted: false, onAbort: [] };
    res.on('close', () => {
      signal.aborted = true;
      signal.onAbort.forEach((fn) => fn());
    });

    try {
      await streamRangeWithPrefetch(st, start, end, res, signal);
    } catch (err) {
      if (!signal.aborted) {
        console.error(`[RangeBridge ${key}] error:`, err.message);
      }
    }

    if (!res.writableEnded) res.end();
  });

  return new Promise((resolve, reject) => {
    bridge.on('error', reject);
    bridge.listen(0, '127.0.0.1', () => {
      resolve({
        bridge,
        port: bridge.address().port
      });
    });
  });
}

// Fetch text from a public subtitle URL
function fetchTextUrl(targetUrl, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5 || !isSafePublicMediaUrl(targetUrl)) {
      return reject(new Error('Invalid subtitle URL.'));
    }
    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(targetUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).href;
        return fetchTextUrl(nextUrl, redirectCount + 1).then(resolve, reject);
      }
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error(`Subtitle source returned HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total <= 10 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

// Convert WebVTT subtitles into clean universal SRT
function convertVttToSrt(vttText) {
  const normalized = vttText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  const formatTime = (t) => {
    const clean = t.trim().split(' ')[0].replace('.', ',');
    const parts = clean.split(':');
    if (parts.length === 2) return `00:${parts[0].padStart(2, '0')}:${parts[1]}`;
    if (parts.length === 3) return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:${parts[2]}`;
    return clean;
  };

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE') || lines[0].startsWith('STYLE') || lines[0].startsWith('Kind:') || lines[0].startsWith('Language:')) {
      continue;
    }

    const arrowIdx = lines.findIndex((l) => l.includes('-->'));
    if (arrowIdx === -1) continue;

    const timeLine = lines[arrowIdx];
    const [rawStart, rawEndRest] = timeLine.split('-->');
    if (!rawStart || !rawEndRest) continue;

    const start = formatTime(rawStart);
    const end = formatTime(rawEndRest.trim().split(/\s+/)[0]);

    const rawTextLines = lines.slice(arrowIdx + 1);
    const cleanLines = rawTextLines
      .map((line) => line
        .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, '')
        .replace(/<\/?[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .trim()
      )
      .filter(Boolean);

    if (!cleanLines.length) continue;

    const text = cleanLines.join('\n');
    if (cues.length > 0 && cues[cues.length - 1].text === text) {
      cues[cues.length - 1].end = end;
    } else {
      cues.push({ start, end, text });
    }
  }

  return cues
    .map((cue, idx) => `${idx + 1}\r\n${cue.start} --> ${cue.end}\r\n${cue.text.replace(/\n/g, '\r\n')}\r\n`)
    .join('\r\n');
}

const SUBTITLE_LANGUAGE_NAMES = {
  en: 'English',
  'en-US': 'English (US)',
  'en-GB': 'English (UK)',
  ur: 'Urdu',
  hi: 'Hindi',
  ar: 'Arabic',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  pt: 'Portuguese',
  tr: 'Turkish',
  id: 'Indonesian',
  ru: 'Russian',
  ja: 'Japanese',
  ko: 'Korean',
  'zh-Hans': 'Chinese (Simplified)',
  'zh-Hant': 'Chinese (Traditional)',
  it: 'Italian',
  nl: 'Dutch',
  bn: 'Bengali',
  pa: 'Punjabi'
};

const POPULAR_AUTO_SUB_LANGS = ['en', 'ur', 'hi', 'ar', 'es', 'fr', 'de', 'pt', 'tr', 'id', 'ru', 'ja', 'ko'];

function extractSubtitleTracks(info) {
  const manual = info.subtitles && typeof info.subtitles === 'object' ? info.subtitles : {};
  const auto = info.automatic_captions && typeof info.automatic_captions === 'object' ? info.automatic_captions : {};

  const tracks = [];
  const seenBaseLangs = new Set();

  const pickTrackEntry = (entries) => {
    if (!Array.isArray(entries)) return null;
    return (
      entries.find((e) => e && e.ext === 'srt' && e.url) ||
      entries.find((e) => e && e.ext === 'vtt' && e.url) ||
      null
    );
  };

  const addTrack = (code, entries, isAuto) => {
    if (tracks.length >= 10) return;
    const baseLang = code.split('-')[0].toLowerCase();
    if (code === 'live_chat') return;
    if (seenBaseLangs.has(baseLang) && isAuto) return;

    const picked = pickTrackEntry(entries);
    if (!picked || !isSafePublicMediaUrl(picked.url)) return;

    seenBaseLangs.add(baseLang);
    const displayName = picked.name || SUBTITLE_LANGUAGE_NAMES[code] || SUBTITLE_LANGUAGE_NAMES[baseLang] || code.toUpperCase();
    tracks.push({
      code,
      label: isAuto ? `${displayName} (Auto-generated)` : displayName,
      url: picked.url,
      sourceExt: picked.ext || 'vtt',
      isAuto
    });
  };

  // 1. Prioritize creator-uploaded manual subtitles
  for (const [code, entries] of Object.entries(manual)) {
    addTrack(code, entries, false);
  }

  // 2. Prioritize original video language auto-captions (often tagged e.g. en-orig)
  for (const [code, entries] of Object.entries(auto)) {
    if (code.endsWith('-orig')) {
      const cleanCode = code.replace(/-orig$/, '');
      addTrack(cleanCode, entries, true);
    }
  }

  // 3. Add popular auto-caption languages
  for (const lang of POPULAR_AUTO_SUB_LANGS) {
    if (auto[lang]) {
      addTrack(lang, auto[lang], true);
    }
  }

  return tracks;
}

// Build option list & stream selection map from raw yt-dlp JSON info
function buildOptionsAndStreams(info, normalizedUrl) {
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];
  const duration = info.duration || 0;

  // Audio streams
  const m4a140 = rawFormats.find((f) => f.format_id === '140' && f.url) ||
                 rawFormats.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.ext === 'm4a' && f.protocol === 'https' && f.url) ||
                 rawFormats.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.url);

  const m4a48 = rawFormats.find((f) => (f.format_id === '139' || f.format_id === '249') && f.url) ||
                rawFormats.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.abr && f.abr <= 64 && f.url) ||
                m4a140;

  const hlsAudio = rawFormats.find((f) => f.format_id === '234' && f.url) ||
                   rawFormats.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.protocol && f.protocol.includes('m3u8'));

  let audioBytes140 = m4a140 ? (m4a140.filesize || m4a140.filesize_approx || parseQueryParam(m4a140.url, 'clen') || 0) : 0;
  if (!audioBytes140 && duration) {
    audioBytes140 = Math.round((128 * 1000 / 8) * duration);
  }

  let audioBytes48 = m4a48 ? (m4a48.filesize || m4a48.filesize_approx || parseQueryParam(m4a48.url, 'clen') || 0) : 0;
  if (!audioBytes48 && duration) {
    audioBytes48 = Math.round((48 * 1000 / 8) * duration);
  }

  const mp3Bytes = Math.round((140 * 1000 / 8) * duration);

  const videoFormats = rawFormats.filter((f) => f.vcodec && f.vcodec !== 'none' && (f.height || f.width) && f.url);
  const combinedHttps = rawFormats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.protocol === 'https' && f.url);

  // Full target resolutions (4K down to 144p, normalized via Math.min for portrait Shorts)
  const standardRes = [
    { h: 2160, tag: '4K',  badge: 'Needs processing', defBitrate: 12000 },
    { h: 1440, tag: '2K',  badge: 'Needs processing', defBitrate: 6500 },
    { h: 1080, tag: 'FHD', badge: 'Needs processing', defBitrate: 2350 },
    { h: 720,  tag: 'HD',  badge: 'HD',               defBitrate: 850 },
    { h: 480,  tag: 'SD',  badge: 'Needs processing', defBitrate: 450 },
    { h: 360,  tag: 'SD',  badge: 'SD',               defBitrate: 280 },
    { h: 240,  tag: 'SD',  badge: 'Needs processing', defBitrate: 150 },
    { h: 144,  tag: 'SD',  badge: 'Needs processing', defBitrate: 70 }
  ];

  const options = [];
  const formatMap = new Map();

  for (const item of standardRes) {
    const candidates = videoFormats.filter((vf) => {
      const normalizedRes = vf.width && vf.height ? Math.min(vf.width, vf.height) : vf.height;
      return normalizedRes === item.h;
    });

    if (!candidates.length) continue;

    // Prefer HTTPS MP4 (H.264/AVC1 first, then AV1/other MP4 for 4K/2K), then HLS, then WebM VP9
    const httpsF =
      candidates.find((c) => c.protocol === 'https' && c.ext === 'mp4' && c.vcodec && c.vcodec.startsWith('avc1') && (c.filesize || c.filesize_approx || parseQueryParam(c.url, 'clen'))) ||
      candidates.find((c) => c.protocol === 'https' && c.ext === 'mp4' && (c.filesize || c.filesize_approx || parseQueryParam(c.url, 'clen'))) ||
      candidates.find((c) => c.protocol === 'https' && c.ext === 'mp4');

    const hlsF =
      candidates.find((c) => c.protocol && c.protocol.includes('m3u8') && c.vcodec && c.vcodec.startsWith('avc1')) ||
      candidates.find((c) => c.protocol && c.protocol.includes('m3u8'));

    const httpsWebmF =
      candidates.find((c) => c.protocol === 'https' && (c.filesize || c.filesize_approx || parseQueryParam(c.url, 'clen'))) ||
      candidates.find((c) => c.protocol === 'https');

    const chosenVideo = httpsF || hlsF || httpsWebmF || candidates[0];
    const matchingCombined = combinedHttps.find((cf) => {
      const normalizedRes = cf.width && cf.height ? Math.min(cf.width, cf.height) : cf.height;
      return normalizedRes === item.h;
    });

    let vSize = chosenVideo ? (chosenVideo.filesize || chosenVideo.filesize_approx || parseQueryParam(chosenVideo.url, 'clen') || 0) : 0;
    if (!vSize && duration) {
      vSize = Math.round((item.defBitrate * 1000 / 8) * duration);
    }

    const hasAudioEmbedded = chosenVideo && chosenVideo.acodec && chosenVideo.acodec !== 'none';
    const totalSize = hasAudioEmbedded ? vSize : (vSize + audioBytes140);
    const id = `height_${item.h}`;
    const isWebmSource = chosenVideo && chosenVideo.ext === 'webm';
    const codecInfo = describeVideoCodec(chosenVideo && chosenVideo.vcodec);

    options.push({
      id,
      group: 'video',
      label: `${item.h}p · MP4${codecInfo.suffix}`,
      compatNote: codecInfo.compatNote,
      quality: `${item.h}p`,
      resolutionTag: item.tag,
      ext: 'mp4',
      type: 'video',
      filesize: totalSize,
      badge: hasAudioEmbedded ? item.tag : item.badge,
      directToken: (IS_VERCEL && matchingCombined && isSafePublicMediaUrl(matchingCombined.url))
        ? signDirectUrl(matchingCombined.url)
        : null
    });

    const chosenAudio = (!hasAudioEmbedded)
      ? ((chosenVideo.protocol && chosenVideo.protocol.includes('m3u8') && !m4a140) ? hlsAudio : m4a140)
      : null;

    formatMap.set(id, {
      mode: hasAudioEmbedded ? 'single' : 'merge',
      ext: 'mp4',
      mimeType: 'video/mp4',
      expectedBytes: totalSize,
      isWebmSource,
      video: {
        url: chosenVideo.url,
        size: chosenVideo.filesize || chosenVideo.filesize_approx || parseQueryParam(chosenVideo.url, 'clen') || 0,
        protocol: chosenVideo.protocol || 'https',
        headers: chosenVideo.http_headers || {}
      },
      audio: chosenAudio ? {
        url: chosenAudio.url,
        size: chosenAudio.filesize || chosenAudio.filesize_approx || parseQueryParam(chosenAudio.url, 'clen') || 0,
        protocol: chosenAudio.protocol || 'https',
        headers: chosenAudio.http_headers || {}
      } : null
    });
  }

  // Audio options
  if (m4a140) {
    options.push({
      id: 'audio_m4a_128',
      group: 'audio',
      label: 'M4A · 128 kbps',
      quality: '128 kbps',
      resolutionTag: 'M4A',
      ext: 'm4a',
      type: 'audio',
      filesize: audioBytes140,
      badge: 'Audio',
      directToken: (IS_VERCEL && isSafePublicMediaUrl(m4a140.url)) ? signDirectUrl(m4a140.url) : null
    });
    formatMap.set('audio_m4a_128', {
      mode: 'single',
      ext: 'm4a',
      mimeType: 'audio/mp4',
      expectedBytes: audioBytes140,
      video: {
        url: m4a140.url,
        size: m4a140.filesize || m4a140.filesize_approx || parseQueryParam(m4a140.url, 'clen') || audioBytes140,
        protocol: m4a140.protocol || 'https',
        headers: m4a140.http_headers || {}
      },
      audio: null
    });
  }

  if (m4a48) {
    options.push({
      id: 'audio_m4a_48',
      group: 'audio',
      label: 'M4A · 48 kbps',
      quality: '48 kbps',
      resolutionTag: 'M4A',
      ext: 'm4a',
      type: 'audio',
      filesize: audioBytes48,
      badge: 'Audio',
      directToken: (IS_VERCEL && isSafePublicMediaUrl(m4a48.url)) ? signDirectUrl(m4a48.url) : null
    });
    formatMap.set('audio_m4a_48', {
      mode: 'single',
      ext: 'm4a',
      mimeType: 'audio/mp4',
      expectedBytes: audioBytes48,
      video: {
        url: m4a48.url,
        size: m4a48.filesize || m4a48.filesize_approx || parseQueryParam(m4a48.url, 'clen') || audioBytes48,
        protocol: m4a48.protocol || 'https',
        headers: m4a48.http_headers || {}
      },
      audio: null
    });
  }

  if (m4a140 || hlsAudio) {
    const srcAudio = m4a140 || hlsAudio;
    options.push({
      id: 'best_audio',
      group: 'audio',
      label: 'MP3 · VBR',
      quality: 'VBR',
      resolutionTag: 'MP3',
      ext: 'mp3',
      type: 'audio',
      filesize: mp3Bytes,
      badge: 'Audio',
      directToken: null
    });
    formatMap.set('best_audio', {
      mode: 'mp3',
      ext: 'mp3',
      mimeType: 'audio/mpeg',
      expectedBytes: mp3Bytes,
      video: null,
      audio: {
        url: srcAudio.url,
        size: srcAudio.filesize || srcAudio.filesize_approx || parseQueryParam(srcAudio.url, 'clen') || audioBytes140,
        protocol: srcAudio.protocol || 'https',
        headers: srcAudio.http_headers || {}
      }
    });
  }

  // Subtitle options (SRT)
  const subTracks = extractSubtitleTracks(info);
  for (const sub of subTracks) {
    const subId = `sub_${sub.code.replace(/[^a-z0-9_-]/gi, '_')}`;
    options.push({
      id: subId,
      group: 'subtitle',
      label: `${sub.label} · SRT`,
      quality: sub.code.toUpperCase(),
      resolutionTag: 'SRT',
      ext: 'srt',
      type: 'subtitle',
      filesize: 0,
      badge: 'Subtitle',
      directToken: null
    });
    formatMap.set(subId, {
      mode: 'subtitle',
      ext: 'srt',
      mimeType: 'application/x-subrip; charset=utf-8',
      expectedBytes: 0,
      subtitle: {
        url: sub.url,
        sourceExt: sub.sourceExt,
        lang: sub.code
      }
    });
  }

  const data = {
    title: info.title || info.fulltitle || 'YouTube Video',
    uploader: info.uploader || info.channel || info.creator || 'YouTube Creator',
    channel: info.channel || info.uploader || info.creator || 'YouTube Creator',
    description: info.description || '',
    duration: info.duration || 0,
    duration_string: info.duration_string || '',
    thumbnail: info.thumbnail || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : ''),
    webpage_url: info.webpage_url || normalizedUrl,
    platform: 'youtube',
    extractor: 'YouTube',
    view_count: info.view_count || null,
    like_count: info.like_count || null,
    comment_count: info.comment_count || null,
    isServerless: IS_VERCEL,
    fallbackMode: false,
    options
  };

  return { data, formatMap };
}

// Health check endpoint (for Koyeb / uptime monitoring)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    ready: isBinaryReady,
    activeStreams: getActiveStreamCount()
  });
});

// Engine status endpoint
app.get('/api/status', (req, res) => {
  res.json({
    ready: isBinaryReady,
    downloadingEngine: !!binaryDownloadPromise
  });
});

// Thumbnail proxy (restricted strictly to official YouTube/Google image hosts)
app.get('/api/thumbnail', thumbLimiter, (req, res) => {
  const imageUrl = req.query.url;
  if (!imageUrl || typeof imageUrl !== 'string' || !isAllowedThumbnailUrl(imageUrl)) {
    return res.status(400).send('Invalid or disallowed thumbnail URL');
  }

  const fetchThumb = (targetUrl, depth = 0) => {
    if (depth > 4 || !isAllowedThumbnailUrl(targetUrl)) {
      if (!res.headersSent) res.status(400).send('Disallowed thumbnail redirect');
      return;
    }

    try {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;
      const upReq = client.get(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': parsed.origin
        }
      }, (proxyRes) => {
        if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
          proxyRes.resume();
          const nextUrl = new URL(proxyRes.headers.location, targetUrl).href;
          return fetchThumb(nextUrl, depth + 1);
        }
        const contentType = proxyRes.headers['content-type'] || 'image/jpeg';
        if (!contentType.startsWith('image/')) {
          proxyRes.resume();
          if (!res.headersSent) res.status(400).send('Upstream response is not an image');
          return;
        }
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        proxyRes.pipe(res);
      });

      upReq.on('error', () => {
        if (!res.headersSent) res.status(500).send('Failed to load thumbnail');
      });

      res.on('close', () => {
        if (!res.writableEnded) upReq.destroy();
      });
    } catch {
      if (!res.headersSent) res.status(400).send('Invalid URL');
    }
  };

  fetchThumb(imageUrl);
});

// Signed direct proxy stream (only allows HMAC-signed server-issued URLs)
app.get('/api/proxy-download', downloadLimiter, (req, res) => {
  const { token, title, ext } = req.query;
  const directUrl = verifyDirectToken(token);
  if (!directUrl) {
    return res.status(403).send('Invalid or expired download token. Please analyze the link again.');
  }

  const streamUrl = (targetUrl, redirectCount = 0) => {
    if (redirectCount > 8) {
      if (!res.headersSent) res.status(502).send('Too many redirects from media source.');
      return;
    }

    if (!isSafePublicMediaUrl(targetUrl)) {
      if (!res.headersSent) res.status(400).send('Disallowed media stream URL.');
      return;
    }

    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    const reqOpts = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': '*/*',
        'Referer': parsed.origin + '/'
      }
    };

    const upReq = client.get(targetUrl, reqOpts, (upRes) => {
      if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
        upRes.resume();
        const nextUrl = new URL(upRes.headers.location, targetUrl).href;
        return streamUrl(nextUrl, redirectCount + 1);
      }

      if (upRes.statusCode && upRes.statusCode >= 400) {
        upRes.resume();
        if (!res.headersSent) {
          res.status(502).send(`Upstream server returned HTTP ${upRes.statusCode}`);
        }
        return;
      }

      res.setHeader('Content-Disposition', buildContentDisposition(title, ext));
      res.setHeader('Content-Type', upRes.headers['content-type'] || 'application/octet-stream');
      if (upRes.headers['content-length']) {
        res.setHeader('Content-Length', upRes.headers['content-length']);
      }
      upRes.pipe(res);
    });

    upReq.on('error', (err) => {
      console.error('Proxy stream error:', err.message);
      if (!res.headersSent) res.status(500).send('Failed to proxy media stream.');
    });

    res.on('close', () => {
      if (!res.writableEnded) upReq.destroy();
    });
  };

  streamUrl(directUrl);
});

// Phase 1: Analyze YouTube URL & populate metadata + full quality & subtitle list
app.post('/api/info', infoLimiter, async (req, res) => {
  const { url } = req.body || {};
  const normalizedUrl = normalizeYouTubeUrl(url);

  if (!normalizedUrl) {
    return res.status(400).json({
      error: 'Please enter a valid YouTube link (e.g., https://youtu.be/... or https://youtube.com/watch?v=...).'
    });
  }

  const cached = infoCache.get(normalizedUrl);
  if (cached && Date.now() - cached.timestamp < INFO_CACHE_TTL_MS) {
    if (!cached.streamsReady && !IS_VERCEL) {
      warmYtDlpStreams(normalizedUrl).catch(() => {});
    }
    return res.json(cached.data);
  }

  // Vercel/serverless without cookies: go straight to the cloud extractor (fast, avoids guaranteed bot-block)
  if (!YTDLP_ENABLED) {
    try {
      const fallbackData = await fetchCloudYouTubeInfo(normalizedUrl);
      infoCache.set(normalizedUrl, {
        timestamp: Date.now(),
        data: fallbackData,
        formatMap: new Map(),
        streamsReady: true
      });
      return res.json(fallbackData);
    } catch (cloudErr) {
      console.error('[Serverless] Cloud extractor failed:', cloudErr.message);
      return res.status(503).json({ error: FRIENDLY_BLOCK_MSG });
    }
  }

  // Fast Path: Sub-second analysis via pre-warmed Innertube + immediate background yt-dlp pre-warm
  const videoId = extractYouTubeVideoId(normalizedUrl);
  if (!IS_VERCEL && videoId && Innertube) {
    try {
      const fast = await fetchFastInnertubeAnalysis(videoId, normalizedUrl);
      if (fast && fast.data && fast.data.options && fast.data.options.length > 0) {
        infoCache.set(normalizedUrl, {
          timestamp: Date.now(),
          data: fast.data,
          formatMap: fast.formatMap,
          streamsReady: false
        });
        // Immediately warm full yt-dlp stream URLs in the background while user picks a format!
        warmYtDlpStreams(normalizedUrl).catch((bgErr) => {
          console.error('[BgWarm] yt-dlp pre-warm error:', bgErr.message);
        });
        return res.json(fast.data);
      }
    } catch (fastErr) {
      if (fastErr && fastErr.statusCode === 400) {
        return res.status(400).json({ error: fastErr.message });
      }
      console.warn('[FastAnalyze] Falling through to yt-dlp:', fastErr.message);
    }
  }

  try {
    const entry = await warmYtDlpStreams(normalizedUrl);
    res.json(entry.data);
  } catch (err) {
    if (err && err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('Info error, falling back to cloud extractor:', err.message);
    try {
      const fallbackData = await fetchCloudYouTubeInfo(normalizedUrl);
      return res.json(fallbackData);
    } catch {
      const rawMsg = (err && err.message) || '';
      const isBlock = /blocked|bot|sign in|confirm you|429|timed out/i.test(rawMsg);
      res.status(isBlock ? 503 : 500).json({
        error: isBlock ? FRIENDLY_BLOCK_MSG : (rawMsg || 'Unable to fetch YouTube video details. Please verify the link and try again.')
      });
    }
  }
});

// Phase 2: Prepare stream ticket before handing directly to the browser's Download Manager
app.post('/api/prepare-download', downloadLimiter, async (req, res) => {
  const { url, format, title, directToken } = req.body || {};
  const normalizedUrl = normalizeYouTubeUrl(url);

  if (!normalizedUrl) {
    return res.status(400).json({ error: 'Valid YouTube URL is required.' });
  }

  if (getActiveStreamCount() >= MAX_CONCURRENT_STREAMS) {
    return res.status(429).json({
      error: 'Server is currently busy with active downloads. Please wait a few seconds and try again.'
    });
  }

  // If a signed direct CDN token is provided (cloud fallback), validate and serve via signed proxy
  if (directToken) {
    const verifiedUrl = verifyDirectToken(directToken);
    if (!verifiedUrl) {
      return res.status(403).json({ error: 'Download session expired. Please analyze the link again.' });
    }
    const ext = format === 'cloud_audio' ? 'mp3' : (format && format.includes('audio') ? 'm4a' : 'mp4');
    return res.json({
      ticketId: null,
      mode: 'direct',
      filename: `${sanitizeFilename(title || 'youtube_video')}.${ext}`,
      downloadUrl: `/api/proxy-download?token=${encodeURIComponent(directToken)}&title=${encodeURIComponent(title || 'youtube_video')}&ext=${ext}`
    });
  }

  let cacheEntry = infoCache.get(normalizedUrl);
  let formatSpec = cacheEntry && cacheEntry.formatMap ? cacheEntry.formatMap.get(format) : null;

  // If video/audio stream URLs aren't ready yet, await the already-running background yt-dlp pre-warm!
  if (!formatSpec) {
    try {
      cacheEntry = await warmYtDlpStreams(normalizedUrl);
      formatSpec = cacheEntry.formatMap.get(format) || cacheEntry.formatMap.values().next().value;
    } catch (err) {
      if (err && err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      // Graceful cloud fallback if yt-dlp is blocked on the host IP
      try {
        const fallbackData = await fetchCloudYouTubeInfo(normalizedUrl);
        const wantAudio = format && (format.includes('audio') || format === 'best_audio');
        const pick = (fallbackData.options || []).find((o) => wantAudio ? o.type === 'audio' : o.type === 'video') || fallbackData.options?.[0];
        if (pick && pick.directToken) {
          return res.json({
            ticketId: null,
            mode: 'direct',
            filename: `${sanitizeFilename(title || fallbackData.title || 'youtube_video')}.${pick.ext}`,
            downloadUrl: `/api/proxy-download?token=${encodeURIComponent(pick.directToken)}&title=${encodeURIComponent(title || fallbackData.title || 'youtube_video')}&ext=${pick.ext}`
          });
        }
      } catch {}
      return res.status(500).json({ error: err.message || 'Could not prepare YouTube stream.' });
    }
  }

  if (!formatSpec) {
    return res.status(404).json({ error: 'Selected quality stream was not found. Please refresh and try again.' });
  }

  // Pre-verify byte sizes in parallel (only when not already known)
  const sizeTasks = [];
  if (formatSpec.video && (!formatSpec.video.protocol || !formatSpec.video.protocol.includes('m3u8')) && !formatSpec.video.size) {
    sizeTasks.push(resolveStreamByteLength(formatSpec.video).then((sz) => { formatSpec.video.size = sz; }));
  }
  if (formatSpec.audio && (!formatSpec.audio.protocol || !formatSpec.audio.protocol.includes('m3u8')) && !formatSpec.audio.size) {
    sizeTasks.push(resolveStreamByteLength(formatSpec.audio).then((sz) => { formatSpec.audio.size = sz; }));
  }
  if (sizeTasks.length) {
    await Promise.all(sizeTasks);
  }

  const ticketId = `st_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const baseTitle = sanitizeFilename(title || cacheEntry.data.title || 'youtube_video');
  const finalTitle = formatSpec.mode === 'subtitle' && formatSpec.subtitle?.lang
    ? `${baseTitle} (${formatSpec.subtitle.lang})`
    : baseTitle;

  const ticket = {
    id: ticketId,
    title: finalTitle,
    mode: formatSpec.mode,
    ext: formatSpec.ext,
    mimeType: formatSpec.mimeType,
    expectedBytes: formatSpec.expectedBytes || 0,
    isWebmSource: !!formatSpec.isWebmSource,
    bytesSent: 0,
    speedBps: 0,
    status: 'ready', // ready -> streaming -> completed / cancelled / error
    error: null,
    video: formatSpec.video || null,
    audio: formatSpec.audio || null,
    subtitle: formatSpec.subtitle || null,
    createdAt: Date.now(),
    startedAt: null
  };

  streamTickets.set(ticketId, ticket);

  res.json({
    ticketId,
    mode: ticket.mode,
    expectedBytes: ticket.expectedBytes,
    filename: `${ticket.title}.${ticket.ext}`,
    downloadUrl: `/api/stream-download/${ticketId}`
  });
});

// Phase 3: Stream directly into the browser's native Download Manager (NO temp disk dump, NO JS Blob!)
app.get('/api/stream-download/:ticketId', downloadLimiter, async (req, res) => {
  const ticket = streamTickets.get(req.params.ticketId);
  if (!ticket) {
    return res.status(404).send('Download link expired. Please click Download again.');
  }

  if (ticket.status !== 'ready') {
    return res.status(409).send('This download stream has already been started.');
  }

  ticket.status = 'streaming';
  ticket.startedAt = Date.now();

  const disposition = buildContentDisposition(ticket.title, ticket.ext);

  // CASE 0: Subtitle Download (converts WebVTT to clean SRT if needed)
  if (ticket.mode === 'subtitle' && ticket.subtitle && ticket.subtitle.url) {
    try {
      const rawText = await fetchTextUrl(ticket.subtitle.url);
      const outputText = ticket.subtitle.sourceExt === 'srt' ? rawText : convertVttToSrt(rawText);
      const payloadBuf = Buffer.from(outputText, 'utf8');

      ticket.bytesSent = payloadBuf.length;
      ticket.expectedBytes = payloadBuf.length;
      ticket.status = 'completed';

      res.writeHead(200, {
        'Content-Disposition': disposition,
        'Content-Type': ticket.mimeType,
        'Content-Length': payloadBuf.length,
        'Cache-Control': 'no-store'
      });
      return res.end(payloadBuf);
    } catch (err) {
      ticket.status = 'error';
      ticket.error = err.message || 'Could not download subtitle track.';
      return res.status(500).send(ticket.error);
    }
  }

  // CASE 1: Direct Single Stream (M4A 128k, M4A 48k, or combined progressive MP4)
  if (ticket.mode === 'single' && ticket.video && ticket.video.size > 0 && (!ticket.video.protocol || !ticket.video.protocol.includes('m3u8'))) {
    const totalSize = ticket.video.size;
    const rangeHdr = req.headers.range;
    let start = 0;
    let end = totalSize - 1;

    if (rangeHdr) {
      const m = rangeHdr.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        start = parseInt(m[1], 10);
        if (m[2]) end = Math.min(totalSize - 1, parseInt(m[2], 10));
      }
      res.writeHead(206, {
        'Content-Disposition': disposition,
        'Content-Type': ticket.mimeType,
        'Content-Length': (end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      });
    } else {
      res.writeHead(200, {
        'Content-Disposition': disposition,
        'Content-Type': ticket.mimeType,
        'Content-Length': totalSize,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      });
    }

    const signal = { aborted: false, onAbort: [] };
    let completedNormally = false;

    res.on('close', () => {
      if (!completedNormally) {
        signal.aborted = true;
        signal.onAbort.forEach((fn) => fn());
        ticket.status = 'cancelled';
      }
    });

    try {
      await streamRangeWithPrefetch(ticket.video, start, end, res, signal, (len) => {
        ticket.bytesSent += len;
        const elapsed = Math.max(0.1, (Date.now() - ticket.startedAt) / 1000);
        ticket.speedBps = Math.round(ticket.bytesSent / elapsed);
      });
      completedNormally = true;
      if (!signal.aborted) ticket.status = 'completed';
    } catch (err) {
      if (!signal.aborted) {
        ticket.status = 'error';
        ticket.error = err.message;
      }
    }

    if (!res.writableEnded) res.end();
    return;
  }

  // CASE 2: Live FFmpeg Merging Pipe (4K/2K/1080p/720p/480p Video+Audio -> Fragmented MP4, or Audio -> MP3)
  if (!FFMPEG_PATH || !fs.existsSync(FFMPEG_PATH)) {
    ticket.status = 'error';
    ticket.error = 'FFmpeg engine is unavailable on server.';
    return res.status(500).send(ticket.error);
  }

  let bridgeInfo = null;
  const needBridgeStreams = {};

  if (ticket.video && (!ticket.video.protocol || !ticket.video.protocol.includes('m3u8')) && ticket.video.size > 0) {
    needBridgeStreams.video = ticket.video;
  }
  if (ticket.audio && (!ticket.audio.protocol || !ticket.audio.protocol.includes('m3u8')) && ticket.audio.size > 0) {
    needBridgeStreams.audio = ticket.audio;
  }

  try {
    if (Object.keys(needBridgeStreams).length > 0) {
      bridgeInfo = await createLocalRangeBridge(needBridgeStreams);
    }
  } catch {
    ticket.status = 'error';
    ticket.error = 'Failed to initialize stream bridge.';
    return res.status(500).send(ticket.error);
  }

  const ffArgs = ['-hide_banner', '-loglevel', 'error', '-probesize', '512k', '-analyzeduration', '500000'];

  if (ticket.mode === 'mp3') {
    const audioInput = needBridgeStreams.audio
      ? `http://127.0.0.1:${bridgeInfo.port}/audio`
      : ticket.audio.url;
    ffArgs.push('-i', audioInput, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', '-flush_packets', '1', '-f', 'mp3', 'pipe:1');
  } else {
    const videoInput = needBridgeStreams.video
      ? `http://127.0.0.1:${bridgeInfo.port}/video`
      : ticket.video.url;
    const isHlsVideo = !needBridgeStreams.video && ticket.video.protocol && ticket.video.protocol.includes('m3u8');

    if (isHlsVideo) ffArgs.push('-http_persistent', '1');
    ffArgs.push('-i', videoInput);

    if (ticket.audio) {
      const audioInput = needBridgeStreams.audio
        ? `http://127.0.0.1:${bridgeInfo.port}/audio`
        : ticket.audio.url;
      const isHlsAudio = !needBridgeStreams.audio && ticket.audio.protocol && ticket.audio.protocol.includes('m3u8');

      if (isHlsAudio) ffArgs.push('-http_persistent', '1');
      ffArgs.push('-i', audioInput, '-c', 'copy');
      if (isHlsAudio) ffArgs.push('-bsf:a', 'aac_adtstoasc');
    } else {
      ffArgs.push('-c', 'copy');
    }

    if (ticket.isWebmSource) {
      ffArgs.push('-strict', '-2');
    }

    ffArgs.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4', 'pipe:1');
  }

  const ff = spawn(FFMPEG_PATH, ffArgs);
  let ffStderr = '';
  let headersSent = false;
  let clientClosed = false;

  const cleanup = () => {
    if (bridgeInfo && bridgeInfo.bridge) {
      try { bridgeInfo.bridge.close(); } catch {}
      bridgeInfo = null;
    }
  };

  res.on('close', () => {
    if (!res.writableEnded && ticket.status === 'streaming') {
      clientClosed = true;
      ticket.status = 'cancelled';
      try { ff.kill('SIGKILL'); } catch {}
      cleanup();
    }
  });

  ff.stderr.on('data', (d) => {
    ffStderr += d.toString();
  });

  ff.stdout.on('data', (chunk) => {
    if (clientClosed) return;

    if (!headersSent) {
      headersSent = true;
      res.writeHead(200, {
        'Content-Disposition': disposition,
        'Content-Type': ticket.mimeType,
        'Cache-Control': 'no-store'
      });
    }

    const ok = res.write(chunk);
    ticket.bytesSent += chunk.length;
    const elapsed = Math.max(0.1, (Date.now() - ticket.startedAt) / 1000);
    ticket.speedBps = Math.round(ticket.bytesSent / elapsed);

    if (!ok) {
      ff.stdout.pause();
      res.once('drain', () => {
        if (!clientClosed) ff.stdout.resume();
      });
    }
  });

  ff.on('close', (code) => {
    cleanup();
    if (clientClosed) return;

    if (code !== 0 && !headersSent) {
      ticket.status = 'error';
      ticket.error = ffStderr.trim() || 'FFmpeg stream merge failed.';
      return res.status(500).send(ticket.error);
    }

    ticket.status = 'completed';
    if (!res.writableEnded) res.end();
  });

  ff.on('error', (err) => {
    cleanup();
    if (clientClosed) return;
    ticket.status = 'error';
    ticket.error = err.message;
    if (!headersSent) res.status(500).send(err.message);
    else if (!res.writableEnded) res.end();
  });
});

// Lightweight live status check for UI while browser downloads
app.get('/api/stream-status/:ticketId', (req, res) => {
  const ticket = streamTickets.get(req.params.ticketId);
  if (!ticket) {
    return res.status(404).json({ error: 'Stream session not found' });
  }
  res.json({
    id: ticket.id,
    status: ticket.status,
    bytesSent: ticket.bytesSent,
    expectedBytes: ticket.expectedBytes,
    speedBps: ticket.speedBps,
    error: ticket.error
  });
});

// Clear cached video metadata and finished stream tickets
app.post('/api/clear-cache', (req, res) => {
  const clearedInfo = infoCache.size;
  infoCache.clear();

  let clearedTickets = 0;
  for (const [id, ticket] of streamTickets.entries()) {
    if (ticket.status !== 'streaming') {
      streamTickets.delete(id);
      clearedTickets += 1;
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, clearedInfo, clearedTickets });
});

if (!IS_VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SnagVids server running on http://0.0.0.0:${PORT} (yt-dlp: ${YT_DLP_PATH}, ffmpeg: ${FFMPEG_PATH || 'missing'})`);
  });
}

module.exports = app;
