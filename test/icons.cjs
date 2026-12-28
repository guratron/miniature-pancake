const { chromium } = require("playwright"), fs = require("fs");
(async () => { const b = await chromium.launch(), p = await b.newPage(); const svg = fs.readFileSync("icon.svg", "utf8");
for (const n of [180, 192, 512]) { await p.setViewportSize({ width: n, height: n }); await p.setContent(`<style>body{margin:0}svg{display:block;width:${n}px}</style>${svg}`); await p.screenshot({ path: `icon-${n}.png` }); } await b.close(); })();
