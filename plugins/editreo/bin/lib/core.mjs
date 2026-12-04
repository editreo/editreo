// Shared logic for the editreo CLI and the session hook. Node 18+, no dependencies.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform, userInfo } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { API_BASE, PUBLIC_KEY_X } from "./config.mjs";

export const HOME = process.env.EDITREO_HOME || join(homedir(), ".editreo");
export const PACKS = join(HOME, "packs");
const LICENSE = join(HOME, "license.json");
const DEVICE = join(HOME, "device.json");

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const writeJson = (p, v) => { mkdirSync(HOME, { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2)); };
const now = () => Math.floor(Date.now() / 1000);

export function deviceId() {
  let d = readJson(DEVICE);
  if (!d) { d = { salt: randomBytes(8).toString("hex") }; writeJson(DEVICE, d); }
  let user = "user";
  try { user = userInfo().username; } catch {}
  return createHash("sha256").update(`${hostname()}|${user}|${platform()}|${d.salt}`).digest("hex").slice(0, 32);
}

// Offline check of a server token with the embedded public key.
export function checkToken(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  try {
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: PUBLIC_KEY_X }, format: "jwk" });
    if (!verify(null, Buffer.from(body), pub, Buffer.from(sig, "base64url"))) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return p.exp > now() && p.dev === deviceId() ? p : null;
  } catch { return null; }
}

export const savedLicense = () => readJson(LICENSE);

export function wipePacks() { rmSync(PACKS, { recursive: true, force: true }); }

export function logout() { rmSync(LICENSE, { force: true }); wipePacks(); }

async function api(path, init = {}) {
  const r = await fetch(API_BASE + path, { ...init, signal: AbortSignal.timeout(15000) });
  return r;
}

// Style list from the server, so new styles show without a plugin update. Falls back to the last saved list, then to `local`.
export async function serverStyles(local, timeout = 8000) {
  const saved = join(HOME, "styles.json");
  try {
    const r = await fetch(API_BASE + "/v1/styles", { signal: AbortSignal.timeout(timeout) });
    const { styles } = await r.json();
    if (!r.ok || !Array.isArray(styles) || !styles.length) throw new Error("bad list");
    writeJson(saved, styles);
    return styles.map((s) => [s.id, s.name]);
  } catch {
    const s = readJson(saved);
    return Array.isArray(s) && s.length ? s.map((x) => [x.id, x.name]) : Object.entries(local);
  }
}

// Returns {ok, token, payload, offline?, error?}. Refreshes when the token has < 2 days left.
export async function getToken({ key, force = false } = {}) {
  const saved = savedLicense() || {};
  key = (key || saved.key || "").trim().toUpperCase();
  if (!key) return { ok: false, error: "No license key. Run: editreo activate ER-XXXX-XXXX-XXXX-XXXX" };
  const cached = key === saved.key ? checkToken(saved.token) : null;
  if (cached && !force && cached.exp - now() > 2 * 86400) return { ok: true, token: saved.token, payload: cached };
  let r;
  try {
    r = await api("/v1/license", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, device: deviceId() }) });
  } catch {
    if (cached) return { ok: true, token: saved.token, payload: cached, offline: true };
    return { ok: false, error: "Cannot reach the Editreo server and no valid offline token. Check your internet." };
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 402 || r.status === 404) { logout(); }
    return { ok: false, status: r.status, error: j.error || `server error ${r.status}` };
  }
  const payload = checkToken(j.token);
  if (!payload) return { ok: false, error: "Server token failed verification. Update the plugin: /plugin marketplace update editreo" };
  writeJson(LICENSE, { key, token: j.token });
  return { ok: true, token: j.token, payload };
}

export const allowed = (payload, style) => payload.styles.includes("*") || payload.styles.includes(style);

// .version holds the server etag of the downloaded pack.
function packMeta(style) {
  try { return { version: readFileSync(join(PACKS, style, ".version"), "utf8").trim() }; } catch { return null; }
}

function unzip(zipPath, dest) {
  // bsdtar reads zip on Windows 10+ and macOS. Git Bash's GNU tar cannot, so call the system one.
  const tar = platform() === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  mkdirSync(dest, { recursive: true });
  execFileSync(tar, ["-xf", zipPath, "-C", dest], { stdio: "ignore" });
}

// Marks this buyer's copy in the license checks (a hash, never the key), so a leaked copy can be traced.
function stampCopy(dir, id) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) stampCopy(p, id);
    else if (/\.(py|mjs|ts|md)$/.test(f)) {
      const s = readFileSync(p, "utf8");
      if (s.includes("__EDITREO_COPY__")) writeFileSync(p, s.replaceAll("__EDITREO_COPY__", id));
    }
  }
}

// Downloads (or keeps) the pack for a style. Returns {ok, dir, version, updated} or {ok:false, error}.
export async function fetchPack(style) {
  const t = await getToken();
  if (!t.ok) return t;
  if (!allowed(t.payload, style)) return { ok: false, error: `"${style}" is not in your ${t.payload.plan} plan. Upgrade at the Editreo pricing page.` };
  const dir = join(PACKS, style);
  const have = packMeta(style);
  let r;
  try {
    r = await api(`/v1/pack/${style}`, { headers: { authorization: `Bearer ${t.token}`, ...(have ? { "x-have-version": String(have.version) } : {}) } });
  } catch {
    if (have) return { ok: true, dir, version: have.version, updated: false, offline: true };
    return { ok: false, error: "Cannot reach the Editreo server to download this style." };
  }
  if (r.status === 304) return { ok: true, dir, version: have.version, updated: false };
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    if (r.status === 402) logout();
    return { ok: false, status: r.status, error: j.error || `server error ${r.status}` };
  }
  const tmp = join(HOME, `.${style}.zip`);
  writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  rmSync(dir, { recursive: true, force: true });
  try { unzip(tmp, dir); } finally { rmSync(tmp, { force: true }); }
  stampCopy(dir, createHash("sha256").update(t.payload.lic).digest("hex").slice(0, 16));
  writeFileSync(join(dir, ".license"), t.payload.lic);
  const version = r.headers.get("x-pack-version") || "";
  writeFileSync(join(dir, ".version"), version);
  return { ok: true, dir, version, updated: true };
}

// ---- setup doctor -------------------------------------------------------
// shell only for .cmd shims (npm on Windows); a shell would mangle python -c arguments.
function run(cmd, args, shell = false) {
  try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000, shell }).trim(); }
  catch { return null; }
}
const firstLine = (s) => (s || "").split(/\r?\n/)[0];

const WIN = platform() === "win32";
const LIBS = "faster-whisper onnxruntime opencv-python-headless scipy numpy pillow fonttools matplotlib yt-dlp edge-tts kokoro-onnx espeakng-loader soundfile";  // last four: narrators for the faceless styles (2026-12)
// Mac: Homebrew's Python blocks plain pip installs, so Editreo keeps its own Python in ~/.editreo/py.
const VENV_PY = join(HOME, "py", "bin", "python");
// One shared Remotion + headless Chrome for every project; `editreo link` points a project's node_modules here.
export const REMOTION_DIR = join(HOME, "remotion");
const RV = "4.0.539"; // must match the packs' template/package.json
const REMOTION_PKGS = `remotion@${RV} @remotion/cli@${RV} @remotion/renderer@${RV} @remotion/bundler@${RV} react@19.2.0 react-dom@19.2.0`;
function remotionReady() {
  try {
    const nm = join(REMOTION_DIR, "node_modules");
    const v = JSON.parse(readFileSync(join(nm, "remotion", "package.json"), "utf8")).version;
    return v === RV && readdirSync(join(nm, ".remotion", "chrome-headless-shell")).length > 0 && `Remotion ${v} + Chrome`;
  } catch { return null; }
}

export function doctor() {
  const cmd = WIN ? "python" : VENV_PY;
  const ver = run(cmd, ["-c", "import sys;print('Python %d.%d.%d'%sys.version_info[:3] if sys.version_info>=(3,10) else '')"]);
  const py = ver ? cmd : null;
  const node = run("node", ["--version"]);
  let hf;
  const checks = [
    // every fix below needs the package manager
    WIN ? { id: "pm", label: "winget", out: run("winget", ["--version"]) }
        : { id: "pm", label: "Homebrew", out: firstLine(run("brew", ["--version"])) },
    // captions need FFmpeg built with libass (the "subtitles" filter)
    { id: "ffmpeg", label: "FFmpeg", out: /\bsubtitles\b/.test(run("ffmpeg", ["-hide_banner", "-filters"]) || "") && firstLine(run("ffmpeg", ["-version"])) },
    { id: "ffmpeg", label: "FFprobe", out: firstLine(run("ffprobe", ["-version"])) },
    { id: "node", label: "Node.js 18+", out: node && Number(node.slice(1).split(".")[0]) >= 18 && node },
    { id: "node", label: "npm", out: WIN ? run("npm --version", [], true) : run("npm", ["--version"]) },
    { id: "python", label: "Python 3.10+", out: ver },
    // find_spec, not import: importing every library takes seconds
    { id: "whisper", label: "Whisper", out: py && run(py, ["-c", "import importlib.metadata as m;print('faster-whisper '+m.version('faster-whisper'))"]) },
    { id: "ytdlp", label: "yt-dlp", out: py && run(py, ["-m", "yt_dlp", "--version"]) },
    { id: "libs", label: "Python tools", out: py && run(py, ["-c", "import sys,importlib.util as u;m=[x for x in 'onnxruntime cv2 scipy numpy PIL fontTools matplotlib'.split() if not u.find_spec(x)];sys.exit(1) if m else print('installed')"]) },
    { id: "remotion", label: "Remotion", out: remotionReady() },
    // `browser path` fails until its own headless Chrome is downloaded
    { id: "hyperframes", label: "Hyperframes", out: (hf = run("hyperframes --version", [], WIN)) && run("hyperframes browser path", [], WIN) && `Hyperframes ${hf} + Chrome` },
  ];
  const pip = `"${WIN ? "python" : VENV_PY}" -m pip install --upgrade`;
  const shared = {
    // npm install --prefix creates the folder; browser ensure downloads Chrome into its node_modules/.remotion
    remotion: `npm install --prefix "${REMOTION_DIR}" --no-audit --no-fund ${REMOTION_PKGS} && cd "${REMOTION_DIR}" && npx remotion browser ensure`,
    whisper: `${pip} faster-whisper onnxruntime`,
    ytdlp: `${pip} yt-dlp`,
    hyperframes: "npm install -g hyperframes@latest && hyperframes browser ensure",
  };
  const fix = WIN ? {
    ...shared,
    pm: "winget is missing: the user installs \"App Installer\" from the Microsoft Store, then reopens the Claude app",
    ffmpeg: "winget install -e --id Gyan.FFmpeg",
    node: "winget install -e --id OpenJS.NodeJS.LTS",
    python: "winget install -e --id Python.Python.3.12",
    libs: `python -m pip install --upgrade ${LIBS}`,
  } : {
    ...shared,
    pm: "Homebrew is missing: the user pastes the install line from https://brew.sh into Terminal (it asks for their Mac password), then reopens the Claude app",
    // plain Homebrew ffmpeg has no libass, so captions need ffmpeg-full on PATH
    ffmpeg: "brew install ffmpeg-full && { brew unlink ffmpeg 2>/dev/null; brew link --overwrite --force ffmpeg-full; }",
    node: "brew install node",
    python: `brew install python@3.12 && "$(brew --prefix)/bin/python3.12" -m venv "${join(HOME, "py")}"`,
    libs: `"${VENV_PY}" -m pip install --upgrade ${LIBS}`,
  };
  for (const c of checks) { c.ok = !!c.out; c.fix = c.ok ? null : fix[c.id]; }
  return { checks, py: py || cmd };
}
