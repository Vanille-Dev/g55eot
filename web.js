const fs = require("fs");
const path = require("path");
const http = require("http");

// ctx: { pages, assets, fallback, render(handler, request) }
module.exports = function startServer(ctx) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60000).unref();

  const server = http.createServer(async (req, res) => {
    const send = (status, type, body, csp = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; form-action 'self'") => {
      res.writeHead(status, { "Content-Type": type, "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" });
      res.end(body);
    };
    try {
      const ip = req.socket.remoteAddress;
      hits.set(ip, (hits.get(ip) || 0) + 1);
      if (hits.get(ip) > 120) return send(429, "text/plain", "Too many requests");

      const url = new URL(req.url, "http://localhost");
      const route = url.pathname.replace(/(.)\/$/, "$1");
      const play = path.join(__dirname, "eot-playground.html");
      if (route === "/play" && fs.existsSync(play))
        return send(200, "text/html; charset=utf-8", fs.readFileSync(play), "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'");
      if (ctx.assets.has(route)) {
        const asset = ctx.assets.get(route);
        return send(200, asset.type, fs.readFileSync(asset.file));
      }
      let page = ctx.pages.get(route);
      if (page === undefined) return send(404, "text/plain; charset=utf-8", ctx.fallback);

      if (page?.fn) {
        let raw = "";
        for await (const part of req) {
          raw += part;
          if (raw.length > 10000) return send(413, "text/plain", "Form too big");
        }
        const request = new Map([
          ["path", route],
          ["query", new Map(url.searchParams)],
          ["form", new Map(new URLSearchParams(raw))],
        ]);
        page = await ctx.render(page, request);
      }
      if (typeof page !== "string") return send(200, "application/json", ctx.json(page));
      send(200, (route.endsWith(".css") ? "text/css" : "text/html") + "; charset=utf-8", page);
    } catch (err) {
      console.log("EOT web error: " + err.message);
      send(500, "text/plain", "Server error");
    }
  });
  server.on("error", (err) => console.log("EOT error: " + err.message));
  const port = Number(process.env.SERVER_PORT) || 3000;
  server.listen(port, () => console.log("Web server on port " + port));
  return server;
};
