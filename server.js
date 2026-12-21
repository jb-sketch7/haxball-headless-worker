import express from "express";
import puppeteer from "puppeteer";

const app = express();
app.use(express.json({ limit: "1mb" }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.static("public"));

const TOKEN = process.env.WORKER_TOKEN;
const MAX_HOSTS = Math.max(1, Number(process.env.MAX_HOSTS || 1));
const MAX_PLAYERS = 30;
const hosts = new Map();
const starting = new Set();

function authenticate(req, res, next) {
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function validId(id) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

async function inspectHost(host) {
  if (!host.browser.connected) {
    return { status: "stopped", roomLink: null, players: 0, maxPlayers: MAX_PLAYERS };
  }

  try {
    const info = await host.page.evaluate(() => {
      let players = null;
      try {
        if (window.__hmRoom && typeof window.__hmRoom.getPlayerList === "function") {
          players = window.__hmRoom.getPlayerList().length;
        }
      } catch {}
      return {
        roomLink: window.__hmRoomLink || null,
        players,
        maxPlayers: window.__hmMaxPlayers || 30
      };
    });

    return {
      status: info.roomLink ? "running" : "starting",
      roomLink: info.roomLink,
      players: info.players,
      maxPlayers: info.maxPlayers
    };
  } catch {
    return { status: "error", roomLink: null, players: null, maxPlayers: MAX_PLAYERS };
  }
}

async function stopHost(id) {
  const host = hosts.get(id);
  if (!host) return;
  hosts.delete(id);
  try {
    await host.browser.close();
  } catch (error) {
    console.error("Browser cleanup:", error.message);
  }
}

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "HaxBall Worker",
    hosts: hosts.size,
    starting: starting.size,
    maxHosts: MAX_HOSTS
  });
});

app.get("/auth/check", authenticate, (req, res) => {
  res.json({ ok: true, authenticated: true });
});

app.get("/hosts", authenticate, async (req, res) => {
  const list = [];
  for (const [id, host] of hosts.entries()) {
    list.push({ id, ...(await inspectHost(host)) });
  }
  res.json({ hosts: list, maxHosts: MAX_HOSTS });
});

app.post("/hosts/:id/:action", authenticate, async (req, res) => {
  const { id, action } = req.params;

  if (!validId(id)) return res.status(400).json({ error: "Invalid host ID" });
  if (!["start", "restart", "stop", "status"].includes(action)) {
    return res.status(404).json({ error: "Unknown action" });
  }

  if (action === "status") {
    const host = hosts.get(id);
    if (!host) return res.json({ ok: true, host_id: id, status: "stopped" });
    return res.json({ ok: true, host_id: id, ...(await inspectHost(host)) });
  }

  if (action === "stop") {
    await stopHost(id);
    return res.json({ ok: true, host_id: id, status: "stopped" });
  }

  const script = req.body?.script;
  if (typeof script !== "string" || !script.trim()) {
    return res.status(400).json({ error: "Missing JavaScript code" });
  }
  if (Buffer.byteLength(script, "utf8") > 1000000) {
    return res.status(413).json({ error: "El script supera el límite de 1 MB." });
  }
  if (starting.has(id)) {
    return res.status(409).json({ error: "Este host ya se está iniciando." });
  }

  try {
    if (hosts.has(id)) await stopHost(id);
    if (hosts.size + starting.size >= MAX_HOSTS) {
      return res.status(429).json({ error: "Maximum host limit reached" });
    }

    starting.add(id);
    const browser = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-features=WebRtcHideLocalIpsWithMdns"
      ]
    });

    try {
      const page = await browser.newPage();
      page.on("pageerror", error => {
        console.error(`[Host ${id}] PAGE ERROR:`, error.message);
      });
      page.on("console", msg => {
        if (msg.type() === "error" || msg.type() === "warning") {
          console.log(`[Host ${id}] BROWSER ${msg.type()}:`, msg.text());
        }
      });
      page.on("requestfailed", request => {
        console.error(`[Host ${id}] REQUEST FAILED:`, request.failure()?.errorText);
      });

      console.log(`[Host ${id}] Abriendo HaxBall...`);
      await page.goto("https://www.haxball.com/headless", {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });
      await page.waitForFunction(
        () => typeof window.HBInit === "function",
        { timeout: 30000 }
      );

      await page.evaluate(() => {
        const originalHBInit = window.HBInit;
        window.__hmRoomLink = null;
        window.__hmRoom = null;
        window.__hmMaxPlayers = 30;

        window.HBInit = function(config = {}) {
          const previousOnRoomLink = config.onRoomLink;
          const nextConfig = {
            ...config,
            maxPlayers: 30,
            onRoomLink: function(url) {
              window.__hmRoomLink = String(url || "");
              if (typeof previousOnRoomLink === "function") {
                previousOnRoomLink(url);
              }
            }
          };
          const room = originalHBInit(nextConfig);
          window.__hmRoom = room;
          return room;
        };
      });

      await page.addScriptTag({ content: script });

      const host = { browser, page, createdAt: Date.now() };
      hosts.set(id, host);

      browser.on("disconnected", () => {
        if (hosts.get(id)?.browser === browser) hosts.delete(id);
      });

      // Give HaxBall time to validate the token and emit the room link.
      await new Promise(resolve => setTimeout(resolve, 8000));
      const state = await inspectHost(host);

      return res.json({
        ok: true,
        host_id: id,
        ...state,
        message: state.roomLink
          ? "Sala creada. Ya puedes compartir el enlace."
          : "El navegador inició el script, pero todavía no recibió el enlace de la sala. Comprueba el token y los errores del host."
      });
    } catch (error) {
      await browser.close();
      throw error;
    }
  } catch (error) {
    console.error("Worker error:", error);
    return res.status(500).json({
      error: "Worker operation failed",
      message: error.message
    });
  } finally {
    starting.delete(id);
  }
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`HaxBall Worker listening on ${PORT}`);
});

async function shutdown() {
  console.log("Stopping all hosts...");
  for (const id of [...hosts.keys()]) await stopHost(id);
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
