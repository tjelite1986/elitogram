import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

const isProd = process.env.NODE_ENV === 'production';
const dataDir = path.resolve(env('DATA_DIR', './data'));
fs.mkdirSync(dataDir, { recursive: true });

// The 18+ cookie key belongs to this app alone. In production it must come from
// the environment; in development a random key is generated and kept on disk.
function adultSecret(): string {
  const fromEnv = process.env.ADULT_COOKIE_SECRET;
  if (fromEnv) return fromEnv;
  if (isProd) throw new Error('ADULT_COOKIE_SECRET must be set in production');
  const file = path.join(dataDir, '.adult-secret');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}

const appOrigin = env('APP_ORIGIN', 'http://localhost:3000').replace(/\/$/, '');

export const config = {
  isProd,
  port: Number(env('PORT', '3000')),
  appOrigin,
  // Extra origins allowed to send writes (e.g. the Vite dev server).
  extraOrigins: env('EXTRA_ORIGINS', isProd ? '' : 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
  cookieSecure: env('COOKIE_SECURE', appOrigin.startsWith('https:') ? 'true' : 'false') === 'true',
  dataDir,
  dbFile: path.join(dataDir, 'elitogram.db'),
  mediaRoot: path.resolve(env('MEDIA_ROOT', './data/media')),
  importDir: path.resolve(env('IMPORT_DIR', './data/import')),
  backupDir: path.resolve(env('BACKUP_DIR', './data/backups')),
  backupKeep: Number(env('BACKUP_KEEP', '7')),
  adultSecret: adultSecret(),
  adultUnlockMinutes: Number(env('ADULT_UNLOCK_MINUTES', '60')),
  sessionDays: Number(env('SESSION_DAYS', '60')),
  adminUsername: process.env.ADMIN_USERNAME || '',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  ytDlpBin: env('YTDLP_BIN', 'yt-dlp'),
  galleryDlBin: env('GALLERYDL_BIN', 'gallery-dl'),
  // pip of the virtualenv that holds yt-dlp and gallery-dl; used by the update job.
  downloaderPip: process.env.DOWNLOADER_PIP || '',
  // The virtualenv's Python itself, for the curl-cffi impersonating
  // fetch (websources.ts); derived from downloaderPip when unset.
  downloaderPython: env('DOWNLOADER_PYTHON', ''),
  // MetArt member session (G5): the value of the session cookie a member
  // browser carries for metart.com, supplied by Thomas in the compose
  // .env exactly like TPDB_API_KEY. It is only ever sent to the MetArt
  // network's own API hosts, never logged, stored or returned; empty
  // means "not configured" and MetArt picture sets then answer that they
  // need a member session (the public API serves thumbnails only).
  metartSessionCookie: env('METART_SESSION_COOKIE', ''),
  ffprobeBin: env('FFPROBE_BIN', 'ffprobe'),
  ffmpegBin: env('FFMPEG_BIN', 'ffmpeg'),
  vapidPublic: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivate: process.env.VAPID_PRIVATE_KEY || '',
  vapidSubject: env('VAPID_SUBJECT', 'mailto:admin@localhost'),
  // Seconds between two Instagram profiles in one sync run (randomised up to 2x).
  igProfileGapSec: Number(env('IG_PROFILE_GAP_SEC', '90')),
  igMaxPostsPerRun: Number(env('IG_MAX_POSTS_PER_RUN', '24')),
  tiktokMaxPostsPerRun: Number(env('TIKTOK_MAX_POSTS_PER_RUN', '20')),
  // Files in the import folder younger than this are still being uploaded.
  importMinAgeSec: Number(env('IMPORT_MIN_AGE_SEC', '120')),
  // Test only (smoke-races.ts): a pause after a reassignment moved its files, so
  // a test can change the post meanwhile. 0 (the default) means no pause.
  testMoveDelayMs: Math.max(0, Math.min(10000, Number(env('TEST_MOVE_DELAY_MS', '0')) || 0)),
  // ThePornDB (performer metadata for 18+ profiles). The key is read from
  // the environment at call time by server/tpdb.ts and is never logged,
  // stored or returned; empty means "not configured" and the performer
  // endpoints answer 503. TPDB_API_BASE exists so tests can point the
  // client at a local stub; production uses the default.
  tpdbApiBase: env('TPDB_API_BASE', 'https://api.theporndb.net').replace(/\/$/, ''),
  // The Movie Database (TMDB performer links): with a credential in the
  // environment the websources adapter reads TMDB's official API instead
  // of the site's pages (server/websources.ts). The credential itself --
  // TMDB_API_KEY (a v3 key) or TMDB_ACCESS_TOKEN (a v4 read token, which
  // wins when both are set) -- is read at call time there and never
  // logged, stored or returned; unset, TMDB links behave exactly as
  // before (page fetch, then a saved page). TMDB_API_BASE exists so tests
  // can point the client at a local stub; production uses the default.
  tmdbApiBase: env('TMDB_API_BASE', 'https://api.themoviedb.org').replace(/\/$/, ''),
  // TheNude (second performer source; no API, pages are fetched and
  // parsed by server/thenude.ts). THENUDE_BASE exists so tests can point
  // the fetch at a local stub; production uses the default.
  thenudeBase: env('THENUDE_BASE', 'https://www.thenude.com').replace(/\/$/, ''),
  // Metadata Hub (the shared metadata service on this Pi). HUB_READS=on
  // serves performer/profile reads from the hub API (HUB_API_BASE) with
  // the local tables as the per-field fallback; off, or when the hub does
  // not answer within HUB_TIMEOUT_MS, reads are exactly the local
  // behaviour. Read-only: no write path ever calls the hub (server/hub.ts).
  hubReads: env('HUB_READS', 'off') === 'on',
  hubApiBase: env('HUB_API_BASE', 'http://192.168.0.143:8091').replace(/\/$/, ''),
  hubTimeoutMs: Number(env('HUB_TIMEOUT_MS', '2500')),
  // Read token for a hub that requires authenticated reads (Metadata Hub
  // 1.1). Empty keeps anonymous reads. Never logged.
  hubApiToken: env('HUB_API_TOKEN', '').trim(),
  // The general audience has a hub client of its own (the hub pins a client
  // to one audience). Unset: general creators are not looked up at all.
  hubApiTokenGeneral: env('HUB_API_TOKEN_GENERAL', '').trim(),
  // Unified Identity (Metadata Hub 1.2). HUB_IDENTITY=on (with HUB_READS
  // on) shows local profiles the hub links to one identity as one combined
  // profile, at read time only: no local row is moved or changed, and a
  // hub that does not answer leaves every profile separate, as today.
  hubIdentity: env('HUB_READS', 'off') === 'on' && env('HUB_IDENTITY', 'off') === 'on',
  staticDir: path.resolve(env('STATIC_DIR', './dist/client')),
};
