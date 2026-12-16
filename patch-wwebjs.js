const fs = require('fs');
const path = require('path');

const clientPath = path.join(__dirname, 'node_modules', 'whatsapp-web.js', 'src', 'Client.js');
let content = fs.readFileSync(clientPath, 'utf8');

// 1. Wait for WAWebSocketModel.Socket in inject()
const injectTarget = "'window.Debug?.VERSION != undefined'";
const injectReplacement = "'window.Debug?.VERSION != undefined && window.require?.(\"WAWebSocketModel\")?.Socket != null'";

if (!content.includes(injectReplacement)) {
  if (!content.includes(injectTarget)) {
    console.error('[PATCH] injectTarget not found in Client.js');
    process.exit(1);
  }
  content = content.replace(injectTarget, injectReplacement);
  console.log('[PATCH] Patched inject() to wait for WAWebSocketModel.Socket.');
}

// 2. Recover from Meta's /login/ redirect using cleared cookies + newest cached HTML
const gotoTarget = `        await page.goto(WhatsWebURL, {
            waitUntil: 'load',
            timeout: 0,
            referer: 'https://whatsapp.com/',
        });

        await this.inject();`;

const gotoReplacement = `        await page.goto(WhatsWebURL, {
            waitUntil: 'load',
            timeout: 0,
            referer: 'https://whatsapp.com/',
        });

        if (page.url().includes('/login')) {
            console.log('[PATCH] WhatsApp Web redirected to /login/; falling back to cached HTML...');
            try {
                const cookies = await page.cookies();
                if (cookies.length) await page.deleteCookie(...cookies);
            } catch {}
            const fsMod = require('fs');
            const pathMod = require('path');
            const cacheRoot = pathMod.resolve(process.cwd(), '.wwebjs_cache');
            let newestHtml = null;
            let newestMtime = 0;
            const scanDir = (dir) => {
                if (!fsMod.existsSync(dir)) return;
                for (const entry of fsMod.readdirSync(dir, { withFileTypes: true })) {
                    const full = pathMod.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        scanDir(full);
                    } else if (/^2\\.3000\\..*\\.html$/.test(entry.name)) {
                        const stat = fsMod.statSync(full);
                        if (stat.mtimeMs > newestMtime) {
                            newestMtime = stat.mtimeMs;
                            newestHtml = full;
                        }
                    }
                }
            };
            scanDir(cacheRoot);
            if (newestHtml) {
                console.log('[PATCH] Serving cached WhatsApp Web HTML:', newestHtml);
                const cachedBody = fsMod.readFileSync(newestHtml, 'utf8');
                await page.setRequestInterception(true);
                page.on('request', (req) => {
                    if (req.url() === WhatsWebURL) {
                        req.respond({ status: 200, contentType: 'text/html', body: cachedBody });
                    } else {
                        req.continue();
                    }
                });
            }
            await page.goto(WhatsWebURL, {
                waitUntil: 'load',
                timeout: 0,
                referer: 'https://whatsapp.com/',
            });
        }

        await this.inject();`;

if (!content.includes("page.url().includes('/login')")) {
  if (!content.includes(gotoTarget)) {
    console.error('[PATCH] gotoTarget not found in Client.js');
    process.exit(1);
  }
  content = content.replace(gotoTarget, gotoReplacement);
  console.log('[PATCH] Patched initialize() to handle /login/ redirects.');
}

fs.writeFileSync(clientPath, content, 'utf8');
