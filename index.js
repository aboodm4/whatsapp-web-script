const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const express = require('express');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');

let shuttingDown = false;

// ============================================================
// منع السيرفر من الانهيار بسبب أخطاء Puppeteer غير المتوقعة
// ============================================================
process.on('unhandledRejection', (reason) => {
  if (shuttingDown) return;
  console.error('[WARN] Unhandled Rejection:', reason?.message || reason);
  if (isDeadBrowserError(reason)) {
    recoverFromDeadBrowser(reason?.message || reason);
  }
});

process.on('uncaughtException', (error) => {
  if (shuttingDown) return;
  console.error('[WARN] Uncaught Exception:', error?.message || error);
  if (isDeadBrowserError(error)) {
    recoverFromDeadBrowser(error?.message || error);
  }
});

// ============================================================
// Express Setup
// ============================================================
const app = express();
app.use(bodyParser.json());
app.use(express.static('public'));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ============================================================
// WhatsApp Client — Factory Pattern
// ============================================================
let client = null;
let lastQrData = null;
let loadingPercent = null;
let loadingMessage = null;
let isAuthenticated = false;
let isRecovering = false; // قفل لمنع استعادة متعددة في نفس الوقت

const AUTH_PATH = path.join(__dirname, '.wwebjs_auth');
const SESSION_ID = String(process.env.WHATSAPP_SESSION_ID || 'whatsapp-session').replace(/[^a-zA-Z0-9_-]/g, '') || 'whatsapp-session';
const SESSION_AUTH_PATH = path.join(AUTH_PATH, `session-${SESSION_ID}`);
const WEB_CACHE_PATH = path.join(__dirname, '.wwebjs_cache', SESSION_ID);
const INIT_TIMEOUT_MS = Math.max(60000, Number(process.env.WHATSAPP_INIT_TIMEOUT_MS) || 300000); // 5 دقائق كحد أقصى بدون تقدّم
const INIT_MAX_TIMEOUT_MS = Math.max(INIT_TIMEOUT_MS, Number(process.env.WHATSAPP_INIT_MAX_TIMEOUT_MS) || 600000); // 10 دقائق سقف إجمالي للتهيئة
const STARTUP_DELAY_MS = Math.max(0, Number(process.env.STARTUP_DELAY_MS) || 0);
const BROWSER_RECYCLE_MS = 24 * 60 * 60 * 1000;
const BROWSER_RSS_CHECK_MS = 10 * 60 * 1000;
const BROWSER_PSS_LIMIT_MB = 2000;
const BROWSER_SETTLE_MS = 30 * 60 * 1000;
const MEMORY_STRIKES_REQUIRED = 2;
const WATCHDOG_STRIKES_REQUIRED = 2;
const LOCK_PATH = path.join(__dirname, `.massar-whatsapp-${SESSION_ID}.lock`);
let initTimer = null;
let startupTimer = null;
let initStartedAt = 0;
let initRetryCount = 0;
let clientGeneration = 0;
let memoryWatchNotBefore = 0;
let memoryStrikes = 0;
let watchdogStrikes = 0;

// كاش Chrome المؤقت فقط. لا تمسح IndexedDB (الجلسة) ولا Service Worker/CacheStorage
// حتى لا يبقى sw.js مسجّلاً بكاش مفقود ولا يعيد المتصفح تحميل الحزم كاملة عند كل إقلاع.
const DISPOSABLE_CACHE_DIRS = [
  'Cache',
  'Code Cache',
  'GPUCache',
];

function pruneBrowserCaches() {
  const profile = path.join(AUTH_PATH, `session-${SESSION_ID}`, 'Default');
  for (const dir of DISPOSABLE_CACHE_DIRS) {
    fs.rmSync(path.join(profile, dir), { recursive: true, force: true });
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function takeSingleInstanceLock() {
  if (fs.existsSync(LOCK_PATH)) {
    const existing = Number(fs.readFileSync(LOCK_PATH, 'utf8'));
    if (pidAlive(existing) && existing !== process.pid) {
      console.error(`[LOCK] WhatsApp is already running as pid ${existing}. Exiting without opening Chrome.`);
      process.exit(0);
    }
  }
  fs.writeFileSync(LOCK_PATH, String(process.pid));
}

function releaseSingleInstanceLock() {
  try {
    if (Number(fs.readFileSync(LOCK_PATH, 'utf8')) === process.pid) {
      fs.rmSync(LOCK_PATH, { force: true });
    }
  } catch {
    // القفل انمسح أو العملية الثانية أخذته
  }
}

function listProcesses() {
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }

  const processes = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const commEnd = stat.lastIndexOf(')');
      if (commEnd === -1) continue;
      const rest = stat.slice(commEnd + 2).split(' ');
      const rssPages = Number(rest[21]);
      processes.push({
        pid: Number(entry),
        ppid: Number(rest[1]),
        rssMb: Number.isFinite(rssPages) ? (rssPages * 4096) / (1024 * 1024) : 0,
      });
    } catch {
      // العملية انتهت أثناء القراءة
    }
  }
  return processes;
}

function processTree(rootPid) {
  if (!rootPid) return [];
  const processes = listProcesses();
  const children = new Map();
  for (const proc of processes) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc);
  }

  const tree = [];
  const stack = processes.filter((proc) => proc.pid === rootPid);
  const seen = new Set();
  while (stack.length) {
    const proc = stack.pop();
    if (!proc || seen.has(proc.pid)) continue;
    seen.add(proc.pid);
    tree.push(proc);
    for (const child of children.get(proc.pid) || []) stack.push(child);
  }
  return tree;
}

function killProcessTree(rootPid) {
  for (const proc of processTree(rootPid).reverse()) {
    try {
      process.kill(proc.pid, 'SIGKILL');
    } catch {
      // العملية انتهت
    }
  }
}

function browserPid(activeClient) {
  try {
    return activeClient?.pupBrowser?.process?.()?.pid || null;
  } catch {
    return null;
  }
}

function readPssMb(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const match = text.match(/^Pss:\s+(\d+)\s+kB/m);
    if (!match) return null;
    return Number(match[1]) / 1024;
  } catch {
    return null;
  }
}

// PSS يقسم الصفحات المشتركة. جمع RSS يعدّها مع كل عملية فيتجاوز حد الحساب السليم.
function browserMemoryMb(rootPid) {
  const tree = processTree(rootPid);
  if (!tree.length) return { mb: 0, metric: 'rss' };

  let pss = 0;
  for (const proc of tree) {
    const value = readPssMb(proc.pid);
    if (value === null) {
      if (!pidAlive(proc.pid)) continue;
      const maxRss = tree.reduce((max, item) => Math.max(max, item.rssMb), 0);
      return { mb: maxRss, metric: 'rss' };
    }
    pss += value;
  }

  return { mb: pss, metric: 'pss' };
}

function normalizeDir(dir) {
  return path.resolve(dir).replace(/[\\/]+$/, '');
}

function sessionUserDataDirs() {
  const name = `session-${SESSION_ID}`;
  return [...new Set([
    path.join(AUTH_PATH, name),
    path.resolve(process.cwd(), '.wwebjs_auth', name),
  ].map(normalizeDir))];
}

function chromeUserDataDir(pid) {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').split('\0');
    const prefixed = args.find((arg) => arg.startsWith('--user-data-dir='));
    if (prefixed) return prefixed.slice('--user-data-dir='.length);
    const index = args.indexOf('--user-data-dir');
    if (index !== -1 && args[index + 1]) return args[index + 1];
    return null;
  } catch {
    return null;
  }
}

function cleanStaleProfileLocks() {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(SESSION_AUTH_PATH, name), { force: true });
    } catch {
      // تجاهل أي خطأ في حال عدم وجود الملف
    }
  }
}

function reapOrphanBrowsers() {
  const expected = new Set(sessionUserDataDirs());
  const live = new Set(processTree(browserPid(client)).map((proc) => proc.pid));
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || live.has(pid)) continue;
    const dataDir = chromeUserDataDir(pid);
    if (!dataDir || !expected.has(normalizeDir(dataDir))) continue;
    console.error(`[REAP] Killing orphan Chrome ${pid} for session ${SESSION_ID}.`);
    killProcessTree(pid);
  }
}

function createClient(generation) {
  const isCurrent = () => generation === clientGeneration;
  const newClient = new Client({
    authStrategy: new LocalAuth({ clientId: SESSION_ID, dataPath: AUTH_PATH }),
    authTimeoutMs: INIT_TIMEOUT_MS, // منع خطأ المهلة 30000ms في سيرفرات الـ VPS
    takeoverOnConflict: true,
    takeoverTimeoutMs: 0,
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', // يمنع تعليق المتصفح في سيرفرات لينكس
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
        '--disable-extensions',
        '--mute-audio',
        '--disk-cache-size=33554432',
        '--media-cache-size=1',
        '--disable-features=Translate,BackForwardCache,MediaRouter',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
      ],
      timeout: INIT_TIMEOUT_MS,
    },
    webVersionCache: {
      type: 'local',
      path: WEB_CACHE_PATH,
    },
  });

  newClient.on('loading_screen', (percent, message) => {
    if (!isCurrent()) return;
    console.log(`[LOADING] ${percent}% - ${message}`);
    const parsed = Number(percent);
    const changed = Number.isFinite(parsed) && parsed !== loadingPercent;
    loadingPercent = Number.isFinite(parsed) ? parsed : null;
    loadingMessage = message ? String(message) : null;
    if (changed && initTimer) {
      resetInitTimeout(generation, false);
    }
  });

  newClient.on('qr', (qr) => {
    if (!isCurrent()) return;
    console.log('[QR] New QR code received. Scan it with your WhatsApp app.');
    qrcodeTerminal.generate(qr, { small: true });
    lastQrData = qr;
    isRecovering = false;
    loadingPercent = null;
    loadingMessage = null;
    isAuthenticated = false;
    initRetryCount = 0;
    // QR ظهر — لغي التايم آوت
    clearInitTimeout();
  });

  newClient.on('authenticated', () => {
    if (!isCurrent()) return;
    console.log('[AUTH] Client authenticated successfully.');
    isAuthenticated = true;
    if (loadingPercent === null || loadingPercent < 100) {
      loadingPercent = 100;
    }
    if (initTimer) {
      resetInitTimeout(generation, false);
    }
  });

  newClient.on('ready', () => {
    if (!isCurrent()) return;
    console.log('[OK] WhatsApp client is ready and connected!');
    lastQrData = null;
    isRecovering = false;
    loadingPercent = null;
    loadingMessage = null;
    isAuthenticated = true;
    initRetryCount = 0;
    memoryStrikes = 0;
    watchdogStrikes = 0;
    memoryWatchNotBefore = Date.now() + BROWSER_SETTLE_MS;
    clearInitTimeout();
    watchPage(newClient);
    // الإرسال لا يحتاج الظهور "متصل". هذا يخفف تحديثات الحالة ولا يوقف مزامنة واتساب ويب.
    newClient.sendPresenceUnavailable().catch((err) => {
      console.log('[PRESENCE] Could not set unavailable:', err?.message);
    });
  });

  newClient.on('call', async (call) => {
    try {
      await call.reject();
    } catch (err) {
      console.log('[CALL] Reject skipped:', err?.message);
    }
  });

  newClient.on('auth_failure', (msg) => {
    if (!isCurrent()) return;
    console.error('[ERROR] Auth failure (session rejected):', msg);
    clearInitTimeout();
    recoverSession(true); // فشل حقيقي في المصادقة: مسح الجلسة لطلب QR جديد
  });

  newClient.on('disconnected', (reason) => {
    if (!isCurrent()) return;
    console.log('[WARN] Client disconnected (will reconnect preserving session):', reason);
    clearInitTimeout();
    recoverSession(false); // انقطاع مؤقت: لا تمسح الجلسة المخزنة!
  });

  return newClient;
}

// Chrome يقدر يقتل الصفحة ويترك كائن الجلسة حيّاً. client.info يبقى موجوداً
// فيظهر واتساب "متصل" بينما كل إرسال يرمي: Attempted to use detached Frame.
const DEAD_BROWSER_PATTERN = /detached Frame|Target closed|Session closed|Execution context was destroyed|Protocol error|page has been closed|browser has disconnected|Page crashed/i;

function errorText(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return String(error.message || error.error || '');
}

function isDeadBrowserError(error) {
  return DEAD_BROWSER_PATTERN.test(errorText(error));
}

function isClientUsable() {
  if (!client || !client.info || !client.pupPage) return false;
  try {
    if (typeof client.pupPage.isClosed === 'function' && client.pupPage.isClosed()) {
      return false;
    }
    const frame = typeof client.pupPage.mainFrame === 'function'
      ? client.pupPage.mainFrame()
      : null;
    return Boolean(frame) && frame.detached !== true;
  } catch (err) {
    return false;
  }
}

function recoverFromDeadBrowser(reason) {
  console.error('[RECOVER] Browser frame is dead:', reason);
  recoverSession(false);
}

function watchPage(activeClient) {
  const page = activeClient.pupPage;
  if (!page || page.__massarGuard) return;
  page.__massarGuard = true;

  page.on('error', (err) => {
    if (client !== activeClient || isRecovering) return;
    recoverFromDeadBrowser(err?.message || 'page crashed');
  });

  page.on('close', () => {
    if (client !== activeClient || isRecovering) return;
    recoverFromDeadBrowser('page closed');
  });
}

function clearInitTimeout() {
  if (initTimer) {
    clearTimeout(initTimer);
    initTimer = null;
  }
}

function nextRetryDelayMs() {
  const delay = Math.min(30000, 3000 * (2 ** Math.min(initRetryCount, 4)));
  initRetryCount += 1;
  return delay;
}

function resetInitTimeout(generation, resetStart = false) {
  if (generation !== clientGeneration || isClientUsable()) return;
  if (resetStart || !initStartedAt) {
    initStartedAt = Date.now();
  }
  const remainingMax = INIT_MAX_TIMEOUT_MS - (Date.now() - initStartedAt);
  if (remainingMax <= 0) return;
  const waitMs = Math.min(INIT_TIMEOUT_MS, remainingMax);
  clearInitTimeout();
  initTimer = setTimeout(() => {
    if (generation !== clientGeneration || isClientUsable() || shuttingDown) return;
    console.error('[TIMEOUT] client.initialize() took too long. Retrying without deleting session or browser cache...');
    // المهلة تخص التهيئة المعلّقة. رفع القفل هنا يسمح للمحاولة التالية أن تكمل.
    isRecovering = false;
    recoverSession(false, { retryDelayMs: nextRetryDelayMs() });
  }, waitMs);
}

function startInitTimeout(generation) {
  resetInitTimeout(generation, true);
}

async function destroyClientWithTimeout(activeClient, timeoutMs = 8000) {
  if (!activeClient) return;
  await Promise.race([
    activeClient.destroy(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('destroy() timed out')), timeoutMs)),
  ]);
}

async function recoverSession(forceClean = false, options = {}) {
  const { pruneCache = false, retryDelayMs = 3000 } = options;
  // منع تشغيل عمليات استعادة متعددة بنفس الوقت (إلا إذا طُلب مسح الجلسة قسراً مثل /disconnect)
  if (shuttingDown || (isRecovering && !forceClean)) {
    console.log('[RECOVER] Recovery already in progress, skipping...');
    return;
  }
  isRecovering = true;
  if (forceClean) initRetryCount = 0;
  const generation = ++clientGeneration;
  lastQrData = null;
  loadingPercent = null;
  loadingMessage = null;
  isAuthenticated = false;
  memoryStrikes = 0;
  watchdogStrikes = 0;
  clearInitTimeout();

  console.log(`[RECOVER] Starting session recovery (forceClean=${forceClean})...`);

  // destroy() أحياناً يترك Chrome شغال. نقتل شجرته حتى ما تتراكم النسخ مع الأشهر.
  const orphanPid = browserPid(client);
  if (client) {
    try {
      await destroyClientWithTimeout(client);
      console.log('[RECOVER] Old client destroyed.');
    } catch (err) {
      // هذا طبيعي — المتصفح ربما أُغلق قبل ما نوصل هون
      console.log('[RECOVER] Destroy skipped (already closed):', err?.message);
    }
    client = null;
  }
  killProcessTree(orphanPid);
  reapOrphanBrowsers();
  cleanStaleProfileLocks();

  // مسح مجلد هذه الجلسة فقط إذا طُلب صراحة (عند تسجيل الخروج المتعمد أو auth_failure)
  if (forceClean && fs.existsSync(SESSION_AUTH_PATH)) {
    try {
      fs.rmSync(SESSION_AUTH_PATH, { recursive: true, force: true });
      console.log(`[RECOVER] Session auth directory deleted (${SESSION_ID}) because forceClean=true.`);
    } catch (err) {
      console.error('[RECOVER] Error deleting session auth directory:', err?.message);
    }
  }

  // لا نمسح الكاش عند TIMEOUT أو الإقلاع حتى لا يضطر Chromium لإعادة تحميل حزم واتساب من الصفر.
  if (pruneCache && !forceClean) {
    pruneBrowserCaches();
  }

  // إعادة المحاولة بالاحتفاظ بالجلسة المخزنة
  const delayMs = forceClean ? 3000 : retryDelayMs;
  console.log(`[RECOVER] Reinitializing client in ${Math.round(delayMs / 1000)} seconds...`);
  setTimeout(() => {
    if (generation !== clientGeneration || shuttingDown) return;
    try {
      reapOrphanBrowsers();
      cleanStaleProfileLocks();
      client = createClient(generation);
      console.log('[RECOVER] New client created. Calling initialize()...');
      startInitTimeout(generation);
      client.initialize().catch(err => {
        if (generation !== clientGeneration || shuttingDown) return;
        console.error('[RECOVER] Initialize failed:', err?.message);
        clearInitTimeout();
        isRecovering = false;
        const failDelay = nextRetryDelayMs();
        setTimeout(() => {
          if (generation === clientGeneration && !shuttingDown) {
            recoverSession(false, { retryDelayMs: failDelay });
          }
        }, failDelay);
      });
    } catch (err) {
      if (generation !== clientGeneration || shuttingDown) return;
      console.error('[RECOVER] Create client failed:', err?.message);
      isRecovering = false;
      const failDelay = nextRetryDelayMs();
      setTimeout(() => {
        if (generation === clientGeneration && !shuttingDown) {
          recoverSession(false, { retryDelayMs: failDelay });
        }
      }, failDelay);
    }
  }, delayMs);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SHUTDOWN] ${signal}. Closing Chrome before exit.`);
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  clearInitTimeout();
  const orphanPid = browserPid(client);
  if (client) {
    try {
      await destroyClientWithTimeout(client);
    } catch (err) {
      console.log('[SHUTDOWN] Destroy skipped:', err?.message);
    }
    client = null;
  }
  killProcessTree(orphanPid);
  releaseSingleInstanceLock();
  process.exit(0);
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

// ============================================================
// أول تشغيل
// ============================================================
function startInitialClient() {
  if (shuttingDown) return;
  reapOrphanBrowsers();
  cleanStaleProfileLocks();
  const startupGeneration = ++clientGeneration;
  client = createClient(startupGeneration);
  console.log('[STARTUP] Client created. Calling initialize()...');
  startInitTimeout(startupGeneration);
  client.initialize().catch(err => {
    if (startupGeneration !== clientGeneration || shuttingDown) return;
    console.error('[STARTUP] Initial client.initialize() failed:', err?.message);
    clearInitTimeout();
    isRecovering = false;
    recoverSession(false, { retryDelayMs: nextRetryDelayMs() });
  });
}

takeSingleInstanceLock();
console.log(`[STARTUP] WhatsApp session "${SESSION_ID}"`);
if (STARTUP_DELAY_MS > 0) {
  console.log(`[STARTUP] Delaying initial browser launch by ${STARTUP_DELAY_MS}ms to avoid concurrent startup spikes.`);
  startupTimer = setTimeout(() => {
    startupTimer = null;
    startInitialClient();
  }, STARTUP_DELAY_MS);
} else {
  startInitialClient();
}

// إذا ماتت صفحة Chrome بدون حدث disconnected، لا ننتظر مستخدماً ليكتشف العطل.
// قراءتان متتاليتان حتى لا تُعاد التهيئة بسبب لحظة عابرة أثناء تحميل الصفحة.
setInterval(() => {
  if (isRecovering || !client || !client.info) return;
  if (isClientUsable()) {
    watchdogStrikes = 0;
    return;
  }
  watchdogStrikes += 1;
  if (watchdogStrikes < WATCHDOG_STRIKES_REQUIRED) {
    console.error('[WATCHDOG] Browser frame looks detached. Waiting for a second check.');
    return;
  }
  watchdogStrikes = 0;
  recoverFromDeadBrowser('watchdog found a detached browser frame');
}, 30000);

// ============================================================
// API Routes
// ============================================================

// serve QR as png
app.get('/qr', async (req, res) => {
  if (!lastQrData) {
    return res.send('<h3>No QR available — client may be already authenticated or initializing. Check server logs.</h3>');
  }
  try {
    const dataUrl = await qrcode.toDataURL(lastQrData);
    const html = `
      <html>
        <head><title>WhatsApp QR</title></head>
        <body style="font-family:Arial; text-align:center; padding:20px;">
          <h2>Scan this QR with WhatsApp (Web)</h2>
          <img src="${dataUrl}" />
          <p>If you already scanned, refresh this page.</p>
        </body>
      </html>
    `;
    res.send(html);
  } catch (e) {
    res.status(500).send('Error generating QR');
  }
});

// simple health and send endpoint example
app.get('/status', (req, res) => {
  const ready = isClientUsable();
  res.json({
    status: 'ok',
    sessionId: SESSION_ID,
    ready,
    hasQr: !!lastQrData,
    loadingPercent: ready ? null : loadingPercent,
    loadingMessage: ready ? null : loadingMessage,
    authenticated: ready ? true : isAuthenticated,
    recovering: isRecovering,
  });
});

app.get('/qr-image', async (req, res) => {
  if (!lastQrData) {
    return res.json({ ok: false, error: 'No QR available right now.' });
  }

  try {
    const qrDataUrl = await qrcode.toDataURL(lastQrData);
    res.json({ ok: true, qrDataUrl });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to generate QR image.' });
  }
});

function normalizeWhatsAppId(to) {
  if (!to) return null;
  const trimmed = String(to).trim();
  if (trimmed.endsWith('@c.us')) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  return digits ? `${digits}@c.us` : null;
}

// Queue system to prevent WhatsApp Ban from burst sending
const messageQueue = [];
let isProcessingQueue = false;

async function processQueue() {
  if (isProcessingQueue || messageQueue.length === 0) return;
  isProcessingQueue = true;

  while (messageQueue.length > 0) {
    const { numberId, message, resolve, reject } = messageQueue.shift();
    try {
      const msg = await client.sendMessage(numberId, message, { sendSeen: false });
      resolve({ ok: true, id: msg ? (msg.id ? msg.id._serialized : null) : null, to: numberId });
    } catch (err) {
      const failure = { ok: false, error: err?.message || 'Unknown send failure' };
      if (isDeadBrowserError(err)) {
        while (messageQueue.length > 0) {
          messageQueue.shift().reject(failure);
        }
        isProcessingQueue = false;
        recoverFromDeadBrowser(failure.error);
        reject(failure);
        return;
      }
      reject(failure);
    }

    // تأخير إجباري بين كل رسالة ورسالة (1.5 ثانية) لحماية الرقم من الحظر
    if (messageQueue.length > 0) {
      await new Promise(r => setTimeout(r, 1500));
    }
  }

  isProcessingQueue = false;
}

// Chrome يسرّب ذاكرة مع بقاء واتساب ويب مفتوحاً. الاستبدال يبقي الجلسة ويعيد بناء المتصفح خلال ثوانٍ.
function scheduleRecycle(delayMs) {
  setTimeout(() => {
    const busy = isProcessingQueue || messageQueue.length > 0;
    if (shuttingDown || isRecovering || busy || !client || !client.info) {
      console.log('[RECYCLE] Browser recycle postponed.');
      scheduleRecycle(busy ? 15 * 60 * 1000 : BROWSER_RECYCLE_MS);
      return;
    }
    console.log('[RECYCLE] Recycling the browser to release leaked memory. Session is kept.');
    recoverSession(false, { pruneCache: true });
    scheduleRecycle(BROWSER_RECYCLE_MS);
  }, delayMs);
}

scheduleRecycle(BROWSER_RECYCLE_MS);

setInterval(() => {
  if (shuttingDown || isRecovering || isProcessingQueue || messageQueue.length > 0 || !client || !client.info) return;
  if (Date.now() < memoryWatchNotBefore) return;
  const rootPid = browserPid(client);
  if (!rootPid) return;
  const usage = browserMemoryMb(rootPid);
  if (usage.mb < BROWSER_PSS_LIMIT_MB) {
    memoryStrikes = 0;
    return;
  }
  memoryStrikes += 1;
  if (memoryStrikes < MEMORY_STRIKES_REQUIRED) {
    console.error(`[RECYCLE] Chrome is using ${Math.round(usage.mb)}MB ${usage.metric}. Waiting for a second sample.`);
    return;
  }
  console.error(`[RECYCLE] Chrome is using ${Math.round(usage.mb)}MB ${usage.metric}. Recycling without deleting the session.`);
  memoryStrikes = 0;
  recoverSession(false, { pruneCache: true });
}, BROWSER_RSS_CHECK_MS);

// simple endpoint to send message (POST: {"to":"phone@c.us","message":"hello"})
app.post('/send', async (req, res) => {
  const { to, message } = req.body;
  if (!to || !message) return res.status(400).json({ ok: false, error: 'to and message required' });

  if (!isClientUsable()) {
    if (client && client.info) {
      recoverFromDeadBrowser('send requested while the browser frame is detached');
    }
    return res.status(503).json({ ok: false, error: 'WhatsApp client is not connected yet (ready=false).' });
  }

  const chatId = normalizeWhatsAppId(to);
  if (!chatId) {
    return res.status(400).json({ ok: false, error: 'Invalid phone/chat id format.' });
  }

  try {
    const numberId = await client.getNumberId(chatId);
    if (!numberId || !numberId._serialized) {
      return res.status(404).json({ ok: false, error: 'This number is not registered on WhatsApp.' });
    }

    // إرسال الرسالة عبر الطابور (Queue) لتجنب الحظر
    try {
      const result = await new Promise((resolve, reject) => {
        messageQueue.push({ numberId: numberId._serialized, message, resolve, reject });
        processQueue(); // تشغيل الطابور إذا كان متوقفاً
      });
      res.json(result);
    } catch (queueErr) {
      if (isDeadBrowserError(queueErr)) recoverFromDeadBrowser(queueErr?.error || queueErr);
      res.status(500).json(queueErr);
    }

  } catch (err) {
    if (isDeadBrowserError(err)) recoverFromDeadBrowser(err?.message || err);
    res.status(500).json({ ok: false, error: err?.message || 'Unknown send failure' });
  }
});

app.post('/disconnect', async (req, res) => {
  try {
    if (client && isClientUsable()) {
      try {
        await Promise.race([
          client.logout(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('logout() timed out')), 5000)),
        ]);
      } catch (err) {
        console.log('Logout warning:', err.message);
      }
    }

    // استعادة الجلسة ومسحها بالكامل لطلب كود QR جديد عند تسجيل الخروج المتعمد
    await recoverSession(true);

    res.json({ ok: true, message: 'Disconnected. Reinitializing for new QR...' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Disconnect failed' });
  }
});

const PORT = process.env.PORT || 4002;
const server = app.listen(PORT, () => {
  console.log(`Express server listening on port ${PORT} (session ${SESSION_ID})`);
});
server.on('error', (err) => {
  console.error(`[ERROR] Express server failed on port ${PORT}:`, err?.message || err);
  releaseSingleInstanceLock();
  process.exit(1);
});
