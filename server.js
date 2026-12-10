
import express from "express";
import puppeteer from "puppeteer";

const app = express();
app.use(express.static("public"));
app.use(express.json({ limit: "1mb" }));

// CORS para conectar Host Manager.ai
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

const TOKEN = process.env.WORKER_TOKEN;
const MAX_HOSTS = Number(process.env.MAX_HOSTS || 1);
const hosts = new Map();

function authenticate(req, res, next) {
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function validId(id) {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id);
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

// Health check
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "HaxBall Worker",
    hosts: hosts.size,
    maxHosts: MAX_HOSTS
  });
});

// Comprobar autenticación
app.get("/auth/check", authenticate, (req, res) => {
  res.json({
    ok: true,
    authenticated: true
  });
});

// Listar hosts
app.get("/hosts", authenticate, (req, res) => {
  res.json({
    hosts: [...hosts.entries()].map(([id, host]) => ({
      id,
      status: host.browser.connected ? "running" : "stopped"
    }))
  });
});

// Iniciar, reiniciar, detener o consultar
app.post("/hosts/:id/:action", authenticate, async (req, res) => {
  const { id, action } = req.params;

  if (!validId(id)) {
    return res.status(400).json({ error: "Invalid host ID" });
  }

  if (!["start", "restart", "stop", "status"].includes(action)) {
    return res.status(404).json({ error: "Unknown action" });
  }

  try {
    let host = hosts.get(id);

    if (action === "status") {
      return res.json({
        ok: true,
        host_id: id,
        status: host?.browser.connected ? "running" : "stopped"
      });
    }

    if (action === "stop") {
      await stopHost(id);
      return res.json({
        ok: true,
        host_id: id,
        status: "stopped"
      });
    }

    if (host) {
      await stopHost(id);
    }

    const script = req.body?.script;

    if (typeof script !== "string" || !script.trim()) {
      return res.status(400).json({
        error: "Missing JavaScript code"
      });
    }

    if (Buffer.byteLength(script, "utf8") > 1000000) {
  return res.status(413).json({
    error: "El script supera el límite de 1 MB."
  });
    }

    if (hosts.size >= MAX_HOSTS) {
      return res.status(429).json({
        error: "Maximum host limit reached"
      });
    }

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

// Detectar errores de JavaScript de HaxBall
page.on("pageerror", error => {
  console.error(`[Host ${id}] PAGE ERROR:`, error.message);
});

// Detectar errores y advertencias del navegador
page.on("console", msg => {
  if (msg.type() === "error" || msg.type() === "warning") {
    console.log(`[Host ${id}] BROWSER ${msg.type()}:`, msg.text());
  }
});

// Detectar solicitudes de red que fallan
page.on("requestfailed", request => {
  console.error(
    `[Host ${id}] REQUEST FAILED:`,
    request.failure()?.errorText
  );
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

      await page.addScriptTag({ content: script });

      hosts.set(id, { browser, page });

      browser.on("disconnected", () => {
        if (hosts.get(id)?.browser === browser) {
          hosts.delete(id);
        }
      });

      return res.json({
        ok: true,
        host_id: id,
        status: "running"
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
  }
});

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`HaxBall Worker listening on ${PORT}`);
});

async function shutdown() {
  console.log("Stopping all hosts...");

  for (const id of [...hosts.keys()]) {
    await stopHost(id);
  }

  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
    
