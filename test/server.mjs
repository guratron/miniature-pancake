// Lokal ersättare för Supabase: inloggning och fotolagring är förenklade, databasen är riktig.
import http from "node:http"; import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path";
const PORT = 4400, REST = "http://127.0.0.1:4401", SECRET = "test-secret-test-secret-test-secret-32", root = path.resolve(import.meta.dirname, "..");
const USERS = { "g@test": 1, "a@test": 2, "x@test": 3 }, files = new Map();
const b = x => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
const jwt = c => { const m = b({ alg: "HS256", typ: "JWT" }) + "." + b({ ...c, exp: Math.floor(Date.now() / 1e3) + 3600 }); return m + "." + crypto.createHmac("sha256", SECRET).update(m).digest("base64url"); };
const body = r => new Promise(k => { const c = []; r.on("data", d => c.push(d)).on("end", () => k(Buffer.concat(c))); });
http.createServer(async (q, r) => {
  const u = new URL(q.url, "http://x"), data = await body(q);
  const json = (s, o) => { r.writeHead(s, { "content-type": "application/json" }); r.end(JSON.stringify(o)); };
  const service = q.headers.apikey === "sb_secret_test";
  if (u.pathname === "/auth/v1/token") {
    const { email, password } = JSON.parse(data), n = USERS[email];
    if (!n || password !== "hemligt") return json(400, { error_code: "invalid_credentials", msg: "Invalid login credentials" });
    const id = `00000000-0000-0000-0000-00000000000${n}`, user = { id, email, aud: "authenticated", role: "authenticated" };
    return json(200, { access_token: jwt({ sub: id, role: "authenticated", email }), token_type: "bearer", expires_in: 3600, refresh_token: "r", user });
  }
  if (u.pathname === "/auth/v1/logout") { r.writeHead(204); return r.end(); }
  if (u.pathname === "/auth/v1/settings") return json(200, { disable_signup: true });
  if (u.pathname === "/auth/v1/admin/users") return service ? json(200, { users: Object.entries(USERS).map(([email, n]) => ({ email, id: `00000000-0000-0000-0000-00000000000${n}` })) }) : json(401, {});
  if (u.pathname.startsWith("/rest/v1/")) {
    const hd = {}; for (const k of ["content-type", "accept", "prefer", "range", "accept-profile", "content-profile"]) if (q.headers[k]) hd[k] = q.headers[k];
    const a = q.headers.authorization || "";
    if (service) hd.authorization = "Bearer " + jwt({ role: "service_role" }); else if (a.split(".").length === 3) hd.authorization = a;
    const x = await fetch(REST + q.url.slice(8), { method: q.method, headers: hd, body: data.length ? data : undefined });
    r.writeHead(x.status, { "content-type": x.headers.get("content-type") || "application/json" }); return r.end(Buffer.from(await x.arrayBuffer()));
  }
  let m;
  if ((m = u.pathname.match(/^\/storage\/v1\/object\/sign\/photos\/(.+)/))) {
    if (q.method === "POST") return files.has(m[1]) ? json(200, { signedURL: `/object/sign/photos/${m[1]}?token=t` }) : json(400, {});
    r.writeHead(200, { "content-type": "image/jpeg" }); return r.end(files.get(m[1]));
  }
  if ((m = u.pathname.match(/^\/storage\/v1\/object\/photos\/(.+)/))) {
    if (q.method === "POST") { const f = await new Response(data, { headers: { "content-type": q.headers["content-type"] } }).formData(); const file = [...f.values()].find(v => typeof v !== "string"); files.set(m[1], Buffer.from(await file.arrayBuffer())); return json(200, { Key: m[1], Id: "x" }); }
    if (!service) return json(400, {});
    if (q.method === "DELETE") { files.delete(m[1]); return json(200, {}); }
    if (!files.has(m[1])) return json(404, {});
    r.writeHead(200, { "content-type": "image/jpeg" }); return r.end(files.get(m[1]));
  }
  if (u.pathname === "/config.js") { r.writeHead(200, { "content-type": "text/javascript" }); return r.end(`window.CONFIG={url:"http://localhost:${PORT}",key:"sb_publishable_test"}`); }
  const f = path.join(root, u.pathname === "/" ? "index.html" : u.pathname);
  if (!f.startsWith(root + path.sep) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  let out = fs.readFileSync(f); if (f.endsWith("index.html")) out = String(out).replaceAll("https://*.supabase.co", `http://localhost:${PORT}`);
  r.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(f)] || "application/json" }); r.end(out);
}).listen(PORT);
