// Builds header-{dark,light}.svg: a rotating ASCII globe whose surface is written
// with the owner's public repo names, ringed by the languages those repos use.
// GitHub READMEs can't run code, so every frame is pre-rendered here and the SVG
// steps through them with CSS.
//
// Usage: GITHUB_TOKEN=... node scripts/globe.mjs <owner> <outDir>
//        REPOS_JSON=repos.json node scripts/globe.mjs <owner> <outDir>   (offline)
import { mkdir, readFile, writeFile } from "node:fs/promises";

const [owner = "th7bo", outDir = "dist"] = process.argv.slice(2);

// Repos to keep off the globe (case-insensitive). Forks, archived, empty and
// test-named repos are already skipped.
const EXCLUDE = new Set([].map((s) => s.toLowerCase()));
const TAGLINES = ["building minecraft mods", "shipping go + kotlin services", "breaking things at 2am"];

// ---------------------------------------------------------------- data

async function loadRepos() {
  if (process.env.REPOS_JSON) return JSON.parse(await readFile(process.env.REPOS_JSON, "utf8"));
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "profile-globe" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const repos = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/users/${owner}/repos?type=owner&per_page=100&page=${page}`, { headers });
    if (!res.ok) throw new Error(`GitHub API repos: ${res.status} ${await res.text()}`);
    const batch = await res.json();
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos;
}

const repos = (await loadRepos())
  .filter((r) => !r.fork && !r.archived && r.size > 0)
  .filter((r) => r.name.toLowerCase() !== owner.toLowerCase() && !EXCLUDE.has(r.name.toLowerCase()))
  .filter((r) => !/(^|[^a-z])test/i.test(r.name))
  .sort((a, b) => Date.parse(b.pushed_at) - Date.parse(a.pushed_at));
if (repos.length < 3) throw new Error(`Only ${repos.length} repos left after filtering`);

const names = repos.map((r) => r.name);
const langCount = {};
for (const r of repos) if (r.language) langCount[r.language] = (langCount[r.language] ?? 0) + 1;
const langs = Object.entries(langCount).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

// ---------------------------------------------------------------- geometry

const W = 900, H = 280;
const G = { x: 676, y: 140, r: 104 };          // globe centre and radius, px
const FS = 8, CW = FS * 0.6, CH = FS;          // glyph cell of the globe grid
const PITCH = 0.38;                            // north pole tipped toward the viewer, rad
const RING = { r: 1.62, pitch: 0.3, roll: -0.18 };
const RC = G.r / CW;                           // globe radius in columns
const N = Math.round(2 * Math.PI * RC);        // loop frames: equator moves ~1 column per frame
const K = 26;                                  // intro (bloom) frames
const FD = 1 / 12;                             // seconds per frame

// Grid covering the globe and the ring, centred on the globe.
const COLS = Math.ceil((2 * RING.r * G.r + 4 * CW) / CW);
const ROWS = Math.ceil((2 * G.r + 2 * CH) / CH);
const X0 = G.x - (COLS / 2) * CW, Y0 = G.y - (ROWS / 2) * CH;

// Deterministic hash and 3D value noise for the continents.
function hash3(x, y, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ 0x7b0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
const fade = (t) => t * t * (3 - 2 * t);
function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const u = fade(x - xi), v = fade(y - yi), w = fade(z - zi);
  const l = (a, b, t) => a + (b - a) * t;
  const c = (dx, dy, dz) => hash3(xi + dx, yi + dy, zi + dz);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), u), l(c(0, 1, 0), c(1, 1, 0), u), v),
    l(l(c(0, 0, 1), c(1, 0, 1), u), l(c(0, 1, 1), c(1, 1, 1), u), v), w);
}
const fbm = (x, y, z) => {
  let s = 0, a = 0.5, f = 1.05;
  for (let o = 0; o < 3; o++, a /= 2, f *= 2.2) s += a * noise(x * f + 11.3, y * f - 4.1, z * f + 7.7);
  return s;
};
// Pick the threshold that leaves ~36% of the surface as land.
const LAND = (() => {
  const v = [];
  for (let i = 0; i < 4000; i++) {
    const y = 1 - (2 * (i + 0.5)) / 4000, r = Math.sqrt(1 - y * y), t = i * 2.39996;
    v.push(fbm(r * Math.cos(t), y, r * Math.sin(t)));
  }
  return v.sort((a, b) => a - b)[Math.floor(v.length * 0.64)];
})();

// Latitude bands, each a closed loop of whole repo names (equator gets the most recent).
const NB = Math.round((Math.PI * G.r) / CH);
const bands = Array.from({ length: NB }, (_, b) => {
  const lat = -Math.PI / 2 + ((b + 0.5) * Math.PI) / NB;
  return { lat, len: Math.max(4, Math.round(2 * Math.PI * RC * Math.cos(lat))) };
});
function fillLoop(len, tokens, start, sep) {
  const parts = [];
  let used = 0, i = start;
  while (parts.length < tokens.length) {
    const t = tokens[i % tokens.length];
    if (used + t.length + sep.length > len) break;
    parts.push(t); used += t.length + sep.length; i++;
  }
  if (!parts.length) return { text: "·".padEnd(len, " ·").slice(0, len), next: start };
  // Spread leftover columns over the separators so the loop has no visible gap.
  let spare = len - used;
  const text = parts.map((p, k) => {
    const extra = Math.floor(spare / (parts.length - k)); spare -= extra;
    return p + sep + " ".repeat(extra);
  }).join("");
  return { text, next: i };
}
{
  let next = 0;
  for (const b of [...bands].sort((p, q) => Math.abs(p.lat) - Math.abs(q.lat))) {
    ({ text: b.text, next } = fillLoop(b.len, names, next, " · "));
  }
}

const RR = RING.r * G.r;
const ringText = fillLoop(Math.round((2 * Math.PI * RR) / CW), langs.map(([l, n]) => `${l.toUpperCase()} ${n}`), 0, "  ·  ").text;
const ringDots = "·  ".repeat(Math.round((2 * Math.PI * RR * 1.09) / CW / 3));

// ---------------------------------------------------------------- frames

// Returns one frame as layer -> row -> [[col, char]].
function frame(spin, ringSpin, reveal = 1) {
  const cells = new Map(); // key -> { layer, ch, z }
  const cs = Math.cos(spin), sn = Math.sin(spin), cp = Math.cos(PITCH), sp = Math.sin(PITCH);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const dx = (X0 + (c + 0.5) * CW - G.x) / G.r, dy = (G.y - (Y0 + (r + 0.5) * CH)) / G.r;
      const d2 = dx * dx + dy * dy;
      if (d2 >= 1) continue;
      if (reveal < 1 && hash3(c, r, 99) > reveal) continue;
      const z = Math.sqrt(1 - d2);
      // view -> body: undo the pitch, then undo the spin.
      const y1 = dy * cp + z * sp, z1 = -dy * sp + z * cp;
      const bx = dx * cs - z1 * sn, bz = dx * sn + z1 * cs, by = y1;
      const lat = Math.asin(Math.max(-1, Math.min(1, by))), lon = Math.atan2(bx, bz);
      const band = bands[Math.min(NB - 1, Math.floor(((lat + Math.PI / 2) / Math.PI) * NB))];
      const ch = band.text[Math.floor((((lon / (2 * Math.PI)) % 1) + 1) % 1 * band.len) % band.len];
      if (ch === " ") continue;
      const land = fbm(bx, by, bz) > LAND;
      cells.set(r * COLS + c, { layer: land ? "land" : "sea", ch: land ? ch.toUpperCase() : ch.toLowerCase(), z: z * G.r });
    }
  }
  // Ring: language names plus a dotted outer track, in their own tilted plane.
  // Hidden behind the globe; where it passes in front, the row under it is cleared
  // so it reads as floating above the surface.
  const rc = Math.cos(RING.roll), rs = Math.sin(RING.roll);
  const pc = Math.cos(RING.pitch), ps = Math.sin(RING.pitch);
  const isRing = (v) => v.layer === "front" || v.layer === "back";
  const shadow = [];
  for (const [text, radius, spinMul] of [[ringText, RR, 1], [ringDots, RR * 1.09, -1]]) {
    const L = text.length;
    for (let j = 0; j < L; j++) {
      if (text[j] === " " || j / L > reveal) continue;
      const a = (2 * Math.PI * j) / L + ringSpin * spinMul;
      const x = -Math.cos(a) * radius, zr = Math.sin(a) * radius;
      const y = -zr * ps, z = zr * pc;                       // pitch about x
      const sx = x * rc - y * rs, sy = x * rs + y * rc;      // roll about z
      const d2 = (sx * sx + sy * sy) / (G.r * G.r);
      if (d2 < 1 && z < 0) continue;
      const c = Math.floor((G.x + sx - X0) / CW), r = Math.floor((G.y - sy - Y0) / CH);
      if (c < 0 || r < 0 || c >= COLS || r >= ROWS) continue;
      const k = r * COLS + c, prev = cells.get(k);
      if (prev && isRing(prev) && prev.z >= z) continue;
      if (prev && !isRing(prev) && z < prev.z) continue;
      cells.set(k, { layer: z > 0 ? "front" : "back", ch: text[j], z });
      if (z > 0 && d2 < 1.1) shadow.push(k - COLS, k + COLS);
    }
  }
  for (const k of shadow) if (cells.has(k) && !isRing(cells.get(k))) cells.delete(k);
  const out = { sea: new Map(), land: new Map(), back: new Map(), front: new Map() };
  for (const [k, v] of cells) {
    const r = Math.floor(k / COLS), row = out[v.layer].get(r) ?? [];
    row.push([k % COLS, v.ch]);
    out[v.layer].set(r, row);
  }
  return out;
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const n1 = (v) => +v.toFixed(1);

function rowsMarkup(rows) {
  let s = "";
  for (const [r, cells] of [...rows].sort((a, b) => a[0] - b[0])) {
    cells.sort((a, b) => a[0] - b[0]);
    const c0 = cells[0][0], c1 = cells[cells.length - 1][0];
    const line = Array(c1 - c0 + 1).fill(" ");
    for (const [c, ch] of cells) line[c - c0] = ch;
    // No textLength here: it makes browsers redo per-glyph layout on every tick
    // (~4x the CPU). Alignment relies on the 0.6em-advance font stack instead.
    s += `<text x="${n1(X0 + c0 * CW)}" y="${n1(Y0 + r * CH + CH * 0.8)}">${esc(line.join(""))}</text>`;
  }
  return s;
}
// Frames are switched with SMIL `display`, so hidden frames cost no layout or paint.
// (CSS visibility keeps all ~160 frames in the render tree: ~3x the CPU.)
function frameMarkup(f, cls, timing) {
  return (timing ? `<g class="${cls}" display="none">${timing}` : "<g>") +
    `<g fill="url(#sea)">${rowsMarkup(f.sea)}</g><g fill="url(#land)">${rowsMarkup(f.land)}</g>` +
    `<g class="rb">${rowsMarkup(f.back)}</g><g class="rf">${rowsMarkup(f.front)}</g></g>`;
}
const sec = (v) => `${v.toFixed(3)}s`;
const introTiming = (k) => `<set attributeName="display" to="inline" begin="${sec(k * FD)}" dur="${sec(FD)}"/>`;
const loopTiming = (i) => `<animate attributeName="display" values="inline;none" keyTimes="0;${(1 / N).toFixed(6)}" calcMode="discrete" dur="${sec(N * FD)}" begin="${sec((K + i) * FD)}" repeatCount="indefinite"/>`;

const easeOut = (t) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
const spinAt = (i) => (-2 * Math.PI * i) / N;     // negative: surface scrolls left like a ticker
const ringAt = (i) => (2 * Math.PI * i) / N;      // ring counter-rotates once per loop
const frames = [];
for (let k = 0; k < K; k++) frames.push(frameMarkup(frame(spinAt(k - K), ringAt(k - K), easeOut((k + 1) / K)), "fr", introTiming(k)));
for (let i = 0; i < N; i++) frames.push(frameMarkup(frame(spinAt(i), ringAt(i)), i ? "fr" : "fr f0", loopTiming(i)));
const stillFrame = frameMarkup(frame(spinAt(Math.round(N * 0.3)), ringAt(Math.round(N * 0.3))), "", "");

// ---------------------------------------------------------------- page

const PIX = {
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
};
function titleRows(word, fill, dx = 0, dy = 0) {
  const TS = 11, TW = TS * 0.6, src = word;
  const lines = Array.from({ length: 7 }, () => []);
  [...word].forEach((ch, li) => PIX[ch].forEach((row, y) => {
    lines[y].push(...[...row].flatMap((p) => (p === "#" ? [fill, fill] : [" ", " "])), li < word.length - 1 ? [" ", " "] : []);
  }));
  let i = 0;
  return lines.map((cols, y) => {
    const s = cols.flat().map((c) => (c === " " ? " " : fill === "*" ? src[i++ % src.length] : c)).join("");
    return `<text x="${44 + dx * TW}" y="${78 + (y + dy) * TS}">${esc(s)}</text>`;
  }).join("");
}

function typewriter(t, still) {
  const SLOT = 4, CYCLE = SLOT * TAGLINES.length, FS2 = 15, TW = FS2 * 0.6, X = 66, Y = 204;
  if (still) return `<text x="${X}" y="${Y}" font-size="${FS2}" fill="${t.fg}">${esc(TAGLINES[0])}</text>`;
  return TAGLINES.map((line, p) => {
    const vals = [0], times = [0];
    const s0 = p * SLOT + 0.15;
    for (let c = 1; c <= line.length; c++) { vals.push(n1(c * TW + 1)); times.push((s0 + c * 0.045) / CYCLE); }
    vals.push(0); times.push((p * SLOT + SLOT - 0.25) / CYCLE);
    if (times.at(-1) < 1) { vals.push(0); times.push(1); }
    return `<clipPath id="t${p}"><rect x="${X}" y="${Y - 16}" width="0" height="22"><animate attributeName="width" values="${vals.join(";")}" keyTimes="${times.map((v) => +v.toFixed(4)).join(";")}" calcMode="discrete" dur="${CYCLE}s" begin="1.4s" repeatCount="indefinite"/></rect></clipPath>` +
      `<text x="${X}" y="${Y}" font-size="${FS2}" fill="${t.fg}" clip-path="url(#t${p})">${esc(line)}</text>`;
  }).join("");
}

function stars(t) {
  let s = "";
  for (let i = 0; s.split("<text").length < 46 && i < 2000; i++) {
    const x = 20 + hash3(i, 1, 5) * (W - 40), y = 18 + hash3(i, 2, 5) * (H - 36);
    if (x < 470 && y > 40) continue;                                   // keep the text side calm
    if (Math.hypot(x - G.x, (y - G.y) * 1.1) < G.r * 1.12) continue;   // not behind the globe
    const ch = ".·.·+*"[Math.floor(hash3(i, 3, 5) * 6)];
    const tw = hash3(i, 4, 5) < 0.4 ? ` class="tw" style="animation-delay:-${(hash3(i, 6, 5) * 5).toFixed(1)}s"` : "";
    s += `<text x="${n1(x)}" y="${n1(y)}" fill="${t.star}" fill-opacity="${(0.25 + hash3(i, 7, 5) * 0.5).toFixed(2)}"${tw}>${ch}</text>`;
  }
  return s;
}

const THEMES = {
  dark: {
    bg: "#0d1117", border: "#2a313c", fg: "#f0f6fc", muted: "#9198a1", accent: "#ffb35c", star: "#c9d1d9",
    disc: ["#121c2b", "#0d1117"], halo: "#4f8bd6", glow: "#ffb35c",
    land: ["#fff4e0", "#ffc078", "#f08a24", "#a34f0c", "#4a2a0c"],
    sea: ["#dbe8ff", "#8db4ec", "#4677bd", "#24426c", "#16243a"],
    ring: ["#4a515b", "#e6edf3"],
    title: ["#ffb35c", "#fff4e0"], shadow: "#4a2a0c",
  },
  light: {
    bg: "#ffffff", border: "#d1d9e0", fg: "#1f2328", muted: "#59636e", accent: "#c2570c", star: "#59636e",
    disc: ["#eef3f9", "#ffffff"], halo: "#3b6ea5", glow: "#c2570c",
    land: ["#ffb066", "#f08a24", "#c2570c", "#8a3a06", "#5b2a0a"],
    sea: ["#a9c7ee", "#6c97cf", "#3b6ea5", "#24466f", "#183150"],
    ring: ["#c4ccd4", "#3d444d"],
    title: ["#c2570c", "#ffb066"], shadow: "#ffd8b0",
  },
};

// still = no motion at all; served to visitors with prefers-reduced-motion via <picture>.
function render(t, still = false) {
  const stops = (cs) => cs.map((c, i) => `<stop offset="${[0, 0.28, 0.55, 0.82, 1][i]}" stop-color="${c}"/>`).join("");
  const hx = G.x - G.r * 0.42, hy = G.y - G.r * 0.48, hr = G.r * 1.55;
  const intro = (K * FD).toFixed(3);
  const date = new Date().toISOString().slice(0, 10);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xml:space="preserve" role="img" aria-label="TH7BO — ${esc(TAGLINES.join(", "))}. An ASCII globe written with ${repos.length} repository names.">
<defs>
<radialGradient id="land" gradientUnits="userSpaceOnUse" cx="${n1(hx)}" cy="${n1(hy)}" r="${n1(hr)}">${stops(t.land)}</radialGradient>
<radialGradient id="sea" gradientUnits="userSpaceOnUse" cx="${n1(hx)}" cy="${n1(hy)}" r="${n1(hr)}">${stops(t.sea)}</radialGradient>
<radialGradient id="disc" gradientUnits="userSpaceOnUse" cx="${n1(hx)}" cy="${n1(hy)}" r="${n1(hr)}"><stop offset="0" stop-color="${t.disc[0]}"/><stop offset="1" stop-color="${t.disc[1]}"/></radialGradient>
<radialGradient id="halo" gradientUnits="userSpaceOnUse" cx="${G.x}" cy="${G.y}" r="${n1(G.r * 1.35)}"><stop offset=".7" stop-color="${t.halo}" stop-opacity="0"/><stop offset=".76" stop-color="${t.halo}" stop-opacity=".22"/><stop offset="1" stop-color="${t.halo}" stop-opacity="0"/></radialGradient>
<radialGradient id="glow" cx="22%" cy="35%" r="55%"><stop offset="0" stop-color="${t.glow}" stop-opacity=".13"/><stop offset="1" stop-color="${t.glow}" stop-opacity="0"/></radialGradient>
<linearGradient id="title" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="420" y2="0"><stop offset=".35" stop-color="${t.title[0]}"/><stop offset=".5" stop-color="${t.title[still ? 0 : 1]}"/><stop offset=".65" stop-color="${t.title[0]}"/>${still ? "" : `<animateTransform attributeName="gradientTransform" type="translate" values="-460 0;460 0;460 0" keyTimes="0;.35;1" dur="7s" begin="2s" repeatCount="indefinite"/>`}</linearGradient>
<clipPath id="card"><rect width="${W}" height="${H}" rx="12"/></clipPath>
</defs>
<style>
/* every font here has a 0.6em advance; Consolas (0.55em) is left out on purpose */
text{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,"DejaVu Sans Mono","Liberation Mono","Lucida Console","Courier New",monospace;white-space:pre}
.gl text{font-size:${FS}px}.rb{fill:${t.ring[0]}}.rf{fill:${t.ring[1]};font-weight:700}
.bloom{transform-origin:${G.x}px ${G.y}px;animation:bloom ${intro}s cubic-bezier(.2,.8,.3,1) both}
@keyframes bloom{0%{transform:scale(.15);opacity:0}30%{opacity:1}100%{transform:none;opacity:1}}
.rise{animation:rise .7s cubic-bezier(.3,1.3,.5,1) both}
@keyframes rise{0%{transform:translateY(14px);opacity:0}100%{transform:none;opacity:1}}
.tw{animation:tw 5s ease-in-out infinite}
@keyframes tw{0%,100%{opacity:1}50%{opacity:.15}}
${still ? "*{animation:none!important}" : "@media (prefers-reduced-motion:reduce){.bloom,.rise,.tw{animation:none}.fr{display:none!important}.f0{display:inline!important}}"}
</style>
<g clip-path="url(#card)">
<rect width="${W}" height="${H}" fill="${t.bg}"/>
<rect width="${W}" height="${H}" fill="url(#glow)"/>
<g font-size="9">${stars(t)}</g>
<g class="bloom">
<circle cx="${G.x}" cy="${G.y}" r="${n1(G.r * 1.35)}" fill="url(#halo)"/>
<circle cx="${G.x}" cy="${G.y}" r="${G.r}" fill="url(#disc)"/>
<g class="gl">
${still ? stillFrame : frames.join("\n")}
</g>
</g>
<g class="rise" style="animation-delay:.15s"><text x="44" y="50" font-size="13" fill="${t.muted}">~/${esc(owner.toLowerCase())} <tspan fill="${t.accent}">$</tspan> ./globe --repos ${repos.length}</text></g>
<g class="rise" style="animation-delay:.3s" font-size="11" font-weight="700"><g fill="${t.shadow}">${titleRows("TH7BO", "/", 1, 0.5)}</g><g fill="url(#title)">${titleRows("TH7BO", "*")}</g></g>
<g class="rise" style="animation-delay:.6s"><text x="44" y="204" font-size="15" fill="${t.accent}">❯</text>${typewriter(t, still)}</g>
<g class="rise" style="animation-delay:.8s"><text x="44" y="238" font-size="12" fill="${t.muted}">${repos.length} repos in orbit · ${langs.length} languages · synced ${date}</text></g>
</g>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="12" fill="none" stroke="${t.border}"/>
</svg>
`;
}

await mkdir(outDir, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  for (const [file, svg] of [[`header-${name}.svg`, render(theme)], [`header-${name}-still.svg`, render(theme, true)]]) {
    await writeFile(`${outDir}/${file}`, svg);
    console.log(`${file.padEnd(24)} ${(svg.length / 1024).toFixed(0).padStart(4)} KB`);
  }
}
console.log(`${repos.length} repos, ${langs.length} languages, ${K} intro + ${N} loop frames`);
