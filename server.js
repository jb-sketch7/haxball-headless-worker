
import express from "express";
import puppeteer from "puppeteer";

const app = express();
app.use(express.json({ limit: "100kb" }));

const TOKEN = process.env.WORKER_TOKEN;
const hosts = new Map();

function authenticate(req, res, next) {
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "HaxBall Worker" });
});

app.post("/hosts/:id/:action", authenticate, async (req, res) => {
  const { id, action } = req.params;
  let host = hosts.get(id);

  try {
    if (action === "start" || action === "restart") {
      if (host) {
        await host.browser.close();
        hosts.delete(id);
      }

      const script = req.body.script;
      if (typeof script !== "string" || !script.trim()) {
        return res.status(400).json({ error: "Missing script" });
      }

      const browser = await puppeteer.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage"
        ]
      });

      const page = await browser.newPage();

      await page.goto("https://www.haxball.com/headless", {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });

      await page.addScriptTag({ content: script });

      hosts.set(id, { browser, page });

      return res.json({ ok: true, status: "running", host_id: id });
    }

    if (action === "stop") {
      if (host) {
        await host.browser.close();
        hosts.delete(id);
      }

      return res.json({ ok: true, status: "stopped", host_id: id });
    }

    if (action === "status") {
      const running = !!host && host.browser.connected;
      return res.json({
        ok: true,
        status: running ? "running" : "stopped",
        host_id: id
      });
    }

    return res.status(404).json({ error: "Unknown action" });

  } catch (error) {
    if (host) {
      try { await host.browser.close(); } catch {}
      hosts.delete(id);
    }

    return res.status(500).json({
      error: "Worker operation failed",
      message: error.message
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`HaxBall Worker listening on ${PORT}`);
});
      
