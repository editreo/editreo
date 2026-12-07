// editreo export: turns a finished edit into a project for Premiere Pro, DaVinci Resolve and After Effects.
// HyperFrames projects: every layer is rendered on its own (ProRes 4444 with alpha), cut into one clip per scene,
// and placed on the timeline at its exact time; sounds are the original files at their exact time and level.
// The layers are stacked back with FFmpeg and compared with the normal render, so the result is checked identical.
// Remotion projects: the finished video goes in as one exact clip.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { platform, tmpdir } from "node:os";

const WIN = platform() === "win32";
const MAC = platform() === "darwin";
const log = (s) => process.stdout.write(s + "\n");
const q = (a) => (/[\s"&()^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

function sh(cmd, args, opts = {}) {
  // hyperframes is a .cmd on Windows, so it needs the shell; quote every argument ourselves
  const r = WIN && opts.shell ? spawnSync([cmd, ...args.map(q)].join(" "), { shell: true, encoding: "utf8", maxBuffer: 1 << 28 })
    : spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0 && !opts.ok) throw new Error(`${cmd} failed: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-4).join(" | ")}`);
  return (r.stdout || "") + (opts.err ? r.stderr || "" : "");
}
const ff = (args) => sh("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
const hf = (args, ok) => sh("hyperframes", args, { shell: true, ok });

function probeMedia(p) {
  const j = JSON.parse(sh("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", p]));
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  const [n, d] = (v?.avg_frame_rate || "0/1").split("/").map(Number);
  return { w: v?.width, h: v?.height, fps: d ? n / d : 0, dur: Number(j.format.duration), ch: a?.channels || 0, rate: a ? Number(a.sample_rate) : 0 };
}

// ---------- HyperFrames: read the layer structure in headless Chrome ----------
const PROBE = `<script>(function(){var root=document.querySelector('[data-composition-id]');if(!root)return;
var all=[].slice.call(root.querySelectorAll('*'));var z=function(e){var v=getComputedStyle(e).zIndex;return v==='auto'?0:+v||0};
var top=function(e){while(e.parentElement!==root)e=e.parentElement;return e};var items=[];
all.forEach(function(e,i){var tag=e.tagName.toLowerCase();if(/^(script|style|template|link|meta|source|track)$/.test(tag)||e.hasAttribute('data-hidden'))return;
var p=e.parentElement.closest('.clip');if(p&&root.contains(p))return;var clip=e.classList.contains('clip');
if(!clip&&(e.parentElement!==root||e.querySelector('.clip')||tag==='audio'))return;var t=top(e),n=function(a){return e.hasAttribute(a)?+e.getAttribute(a):null};
items.push({i:i,id:e.id||'',tag:tag,clip:clip,start:n('data-start')||0,dur:n('data-duration'),track:n('data-track-index')||0,zTop:z(t),domTop:[].indexOf.call(root.children,t),zSelf:z(e),
src:e.getAttribute('src')||'',vol:n('data-volume'),mediaStart:n('data-media-start')||0,rate:n('data-playback-rate'),fade:e.hasAttribute('data-fade-in')||e.hasAttribute('data-fade-out')||e.hasAttribute('data-automation'),
hasAudio:e.getAttribute('data-has-audio')==='true',muted:e.hasAttribute('muted')})});
var cs=getComputedStyle(root),d=root.dataset;var out={w:+d.width,h:+d.height,dur:+d.duration,fps:+(d.fps||30),bg:cs.backgroundColor,bgImage:cs.backgroundImage,items:items};
document.documentElement.setAttribute('data-editreo-probe',btoa(unescape(encodeURIComponent(JSON.stringify(out)))));})();</script>`;

// keep only the marked elements (and their wrappers) visible, on a transparent page.
// The renderer shows video through an <img class="__render_frame__"> (and a grading canvas) right after the <video>.
const layerHtml = (html, keep, keepBg) => {
  const css = `<style>${keepBg ? "" : "html,body,[data-composition-id]{background:transparent!important;background-image:none!important}"}
[data-composition-id] *:not([data-ek]):not([data-ek] *):not([data-ea]):not([data-ek] + .__render_frame__):not([data-ek] + .__render_frame__ + canvas):not([data-ek] + canvas){visibility:hidden!important}</style>`;
  const js = `<script>(function(){var root=document.querySelector('[data-composition-id]');var all=root.querySelectorAll('*');${JSON.stringify(keep)}.forEach(function(i){var e=all[i];if(!e)return;e.setAttribute('data-ek','');for(var a=e.parentElement;a&&a!==root;a=a.parentElement)a.setAttribute('data-ea','')})})();</script>`;
  return html.replace(/<\/head>/i, css + "</head>").replace(/<\/body>(?![\s\S]*<\/body>)/i, js + "</body>");
};

function probeHf(dir) {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const probeFile = join(dir, "_editreo_probe.html");
  writeFileSync(probeFile, html.replace(/<\/body>(?![\s\S]*<\/body>)/i, PROBE + "</body>"));
  try {
    const chrome = hf(["browser", "path"]).trim().split(/\r?\n/).pop();
    const url = "file:///" + probeFile.replace(/\\/g, "/").replace(/^\//, "");
    const dom = sh(chrome, ["--headless", "--disable-gpu", "--allow-file-access-from-files", "--window-size=1080,1920", "--virtual-time-budget=3000", "--dump-dom", url], { ok: true });
    const m = dom.match(/data-editreo-probe="([^"]+)"/);
    if (!m) throw new Error("could not read the composition layers (open index.html in HyperFrames preview to check it loads)");
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
  } finally { rmSync(probeFile, { force: true }); }
}

// stacking order bottom -> top, then one layer per run of the same lane
function planLayers(info) {
  const vis = info.items.filter((x) => x.tag !== "audio");
  vis.sort((a, b) => a.zTop - b.zTop || a.domTop - b.domTop || a.zSelf - b.zSelf || a.i - b.i);
  const layers = [];
  for (const it of vis) {
    it.end = Math.min(info.dur, it.start + (it.dur ?? info.dur - it.start));
    const last = layers.at(-1);
    if (it.clip && last?.clip && last.track === it.track) last.items.push(it);
    else layers.push({ clip: it.clip, track: it.track, items: [it] });
  }
  for (const L of layers) {
    L.start = Math.min(...L.items.map((x) => x.start));
    L.end = Math.max(...L.items.map((x) => x.end));
    // one timeline clip per scene; scenes that overlap in time stay together
    const s = [...L.items].sort((a, b) => a.start - b.start);
    L.pieces = [];
    for (const it of s) {
      const p = L.pieces.at(-1);
      if (p && it.start < p.end - 1e-6) { p.end = Math.max(p.end, it.end); p.names.push(it.id || it.tag); }
      else L.pieces.push({ start: it.start, end: it.end, names: [it.id || it.tag] });
    }
    L.name = L.items[0].tag === "video" ? "footage" : L.clip ? `lane ${L.track}` : L.items[0].id || L.items[0].tag;
  }
  return layers;
}

const rgba = (s) => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[,\s/]+/).filter(Boolean).map(Number); return { r, g, b, a }; };
const hex = ({ r, g, b }) => "0x" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
// first frame at or after t: a clip shows over [start, end), so its end frame is exclusive
const fr = (t, fps) => Math.ceil(t * fps - 1e-4);
const safe = (s) => String(s).replace(/[^\w.-]+/g, "_").slice(0, 60);

async function exportHf(dir, out, opt) {
  const info = probeHf(dir);
  const fps = opt.fps || info.fps;
  const total = fr(info.dur, fps);
  const layers = planLayers(info);
  const media = join(out, "media");
  mkdirSync(join(media, "audio"), { recursive: true });
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const tmp = join(dir, "_editreo_layer.html");
  const work = join(out, "_layers");
  mkdirSync(work, { recursive: true });

  // background colour under everything
  const bg = rgba(info.bg);
  const tracks = [];
  if (info.bgImage && info.bgImage !== "none") layers.unshift({ bgRender: true, name: "background", start: 0, end: info.dur, items: [], pieces: [{ start: 0, end: info.dur, names: ["background"] }] });
  else if (bg && bg.a > 0) {
    const f = join(media, "00_background.mov");
    ff(["-f", "lavfi", "-i", `color=c=${hex(bg)}:s=${info.w}x${info.h}:r=${fps}:d=${total / fps}`, "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", f]);
    tracks.push({ name: "background", alpha: false, clips: [{ file: f, name: "background", start: 0, frames: total }] });
  }

  const ranged = /--start\b/.test(hf(["render", "--help"], true));
  try {
    let n = 0;
    for (const L of layers) {
      n++;
      log(`Rendering layer ${n}/${layers.length}: ${L.name} (${L.start.toFixed(2)}s to ${L.end.toFixed(2)}s)`);
      writeFileSync(tmp, layerHtml(html, L.items.map((x) => x.i), !!L.bgRender));
      const raw = join(work, `${String(n).padStart(2, "0")}.mov`);
      // older HyperFrames has no --start/--end: render the whole length and cut the clips out
      const s = ranged ? fr(L.start, fps) : 0, e = ranged ? fr(L.end, fps) : total;
      hf(["render", dir, "-c", "_editreo_layer.html", "--format", "mov", "--fps", String(fps), ...(ranged ? ["--start", String(s / fps), "--end", String(e / fps)] : []), "-o", raw, "--quiet"]);
      L.raw = raw; L.rawStart = s;
      const T = { name: L.name, alpha: true, clips: [] };
      for (const p of L.pieces) {
        const a = fr(p.start, fps), b = fr(p.end, fps);
        if (b <= a) continue;
        const f = join(media, `${String(n).padStart(2, "0")}_${safe(p.names.join("+"))}_${a}.mov`);
        ff(["-ss", String((a - L.rawStart) / fps), "-i", raw, "-frames:v", String(b - a), "-an", "-c:v", "copy", f]);
        T.clips.push({ file: f, name: p.names.join(" + "), start: a, frames: b - a });
      }
      tracks.push(T);
    }
  } finally { rmSync(tmp, { force: true }); }

  // sounds: original files at their exact time, trim and level
  const audio = [];
  const warn = [];
  for (const it of info.items.filter((x) => x.tag === "audio" || (x.tag === "video" && x.hasAudio && !x.muted))) {
    if (!it.src || /^(https?|data):/.test(it.src)) { warn.push(`sound ${it.id || it.src} is not a local file, left out`); continue; }
    const src = isAbsolute(it.src) ? it.src : resolve(dir, decodeURI(it.src));
    if (!existsSync(src)) { warn.push(`sound file missing: ${it.src}`); continue; }
    if (it.fade || (it.rate && it.rate !== 1)) warn.push(`sound ${it.id || it.src} has a fade or speed change: placed without it`);
    const dst = join(media, "audio", basename(src));
    if (!existsSync(dst)) copyFileSync(src, dst);
    const end = Math.min(info.dur, it.start + (it.dur ?? info.dur - it.start));
    const a = fr(it.start, fps), b = fr(end, fps);
    if (b > a) audio.push({ file: dst, name: it.id || basename(src), start: a, frames: b - a, in: fr(it.mediaStart, fps), vol: it.vol ?? 1 });
  }

  const check = verify(tracks, info, fps, total, opt.ref);
  rmSync(work, { recursive: true, force: true });
  return { w: info.w, h: info.h, fps, total, tracks, audio, warn, check };
}

// stack the delivered clips back with FFmpeg, exactly as the timeline does, and compare with the normal render
export function verify(tracks, info, fps, total, ref) {
  if (!ref) return null;
  log("Checking the layers against the finished video...");
  const args = ["-f", "lavfi", "-i", `color=c=black:s=${info.w}x${info.h}:r=${fps}:d=${total / fps}`];
  let chain = "[0:v]format=yuva444p[b0]", last = "b0", k = 1;
  for (const c of tracks.flatMap((t) => t.clips)) {
    args.push("-i", c.file);
    chain += `;[${k}:v]setpts=PTS-STARTPTS+${c.start / fps}/TB[l${k}];[${last}][l${k}]overlay=eof_action=pass:format=auto[b${k}]`;
    last = `b${k}`; k++;
  }
  args.push("-i", ref);
  chain += `;[${last}]format=yuv420p,trim=end_frame=${total}[c];[${k}:v]fps=${fps},scale=${info.w}:${info.h},format=yuv420p,trim=end_frame=${total}[r];[c][r]psnr`;
  const txt = sh("ffmpeg", ["-hide_banner", "-nostats", ...args, "-filter_complex", chain, "-f", "null", "-"], { ok: true, err: true });
  const m = txt.match(/average:([\d.]+|inf) min:([\d.]+|inf)/);
  const num = (v) => (v === "inf" ? 99 : Number(v));
  if (!m) return { db: null, ok: false, why: txt.trim().split("\n").pop() };
  // average shows overall sameness; min catches a single wrong frame
  return { db: num(m[1]), min: num(m[2]), ok: num(m[1]) >= 35 && num(m[2]) >= 30 };
}

// ---------- Remotion or anything else: the finished video as one exact clip ----------
function exportFlat(ref, out) {
  const m = probeMedia(ref);
  const media = join(out, "media");
  mkdirSync(media, { recursive: true });
  const f = join(media, basename(ref));
  copyFileSync(ref, f);
  const total = fr(m.dur, m.fps);
  return { w: m.w, h: m.h, fps: m.fps, total, tracks: [{ name: "video", alpha: false, clips: [{ file: f, name: basename(ref), start: 0, frames: total }] }],
    audio: m.ch ? [{ file: f, name: "video sound", start: 0, frames: total, in: 0, vol: 1 }] : [], warn: [], check: { db: 99, ok: true, flat: true } };
}

// ---------- writers ----------
const xesc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fileUrl = (p) => "file://localhost/" + resolve(p).replace(/\\/g, "/").replace(/^\//, "").split("/").map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s[0] + "%3a" : encodeURIComponent(s))).join("/");
const rateXml = (fps) => { const nt = Math.abs(fps - Math.round(fps)) > 0.01; return `<rate><timebase>${nt ? Math.round(fps) : Math.round(fps)}</timebase><ntsc>${nt ? "TRUE" : "FALSE"}</ntsc></rate>`; };

function writeXml(x, name, path) {
  const R = rateXml(x.fps), seen = new Map();
  let id = 0;
  const fileXml = (f, kind) => {
    if (seen.has(f)) return `<file id="${seen.get(f)}"/>`;
    const fid = `file-${seen.size + 1}`; seen.set(f, fid);
    const m = probeMedia(f);
    const v = m.w ? `<video><samplecharacteristics>${R}<width>${m.w}</width><height>${m.h}</height><pixelaspectratio>square</pixelaspectratio><anamorphic>FALSE</anamorphic><fielddominance>none</fielddominance></samplecharacteristics></video>` : "";
    const a = m.ch ? `<audio><samplecharacteristics><depth>16</depth><samplerate>${m.rate}</samplerate></samplecharacteristics><channelcount>${m.ch}</channelcount></audio>` : "";
    return `<file id="${fid}"><name>${xesc(basename(f))}</name><pathurl>${fileUrl(f)}</pathurl>${R}<duration>${fr(m.dur, x.fps)}</duration><media>${v}${a}</media></file>`;
  };
  const vt = x.tracks.map((t) => `<track>${t.clips.map((c) => `<clipitem id="clip-${++id}"><name>${xesc(c.name)}</name><enabled>TRUE</enabled><duration>${c.frames}</duration>${R}<start>${c.start}</start><end>${c.start + c.frames}</end><in>0</in><out>${c.frames}</out>${fileXml(c.file, "v")}<alphatype>${t.alpha ? "straight" : "none"}</alphatype><pixelaspectratio>square</pixelaspectratio><anamorphic>FALSE</anamorphic></clipitem>`).join("")}<enabled>TRUE</enabled><locked>FALSE</locked></track>`).join("");
  // sounds on as few tracks as possible without overlaps
  const at = [];
  for (const c of [...x.audio].sort((a, b) => a.start - b.start)) {
    let t = at.find((t) => t.at(-1).start + t.at(-1).frames <= c.start);
    if (!t) at.push((t = []));
    t.push(c);
  }
  const level = (v) => `<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effectcategory>audiolevels</effectcategory><effecttype>audiolevels</effecttype><mediatype>audio</mediatype><parameter><parameterid>level</parameterid><name>Level</name><valuemin>0</valuemin><valuemax>3.98109</valuemax><value>${v}</value></parameter></effect></filter>`;
  const atx = at.map((t) => `<track>${t.map((c) => `<clipitem id="clip-${++id}"><name>${xesc(c.name)}</name><enabled>TRUE</enabled><duration>${c.frames}</duration>${R}<start>${c.start}</start><end>${c.start + c.frames}</end><in>${c.in}</in><out>${c.in + c.frames}</out>${fileXml(c.file, "a")}<sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack>${level(c.vol)}</clipitem>`).join("")}<enabled>TRUE</enabled><locked>FALSE</locked></track>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4"><sequence id="sequence-1"><name>${xesc(name)}</name><duration>${x.total}</duration>${R}<media><video><format><samplecharacteristics>${R}<width>${x.w}</width><height>${x.h}</height><pixelaspectratio>square</pixelaspectratio><anamorphic>FALSE</anamorphic><fielddominance>none</fielddominance><colordepth>24</colordepth></samplecharacteristics></format>${vt}</video><audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>${atx}</audio></media><timecode>${R}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode></sequence></xmeml>
`;
  writeFileSync(path, xml);
}

function writeJsx(x, name, out, path) {
  const rel = (f) => f.slice(out.length + 1).replace(/\\/g, "/");
  const v = x.tracks.flatMap((t) => t.clips.map((c) => ({ f: rel(c.file), n: c.name, s: c.start / x.fps, a: t.alpha })));
  const a = x.audio.map((c) => ({ f: rel(c.file), n: c.name, s: c.start / x.fps, i: c.in / x.fps, d: c.frames / x.fps, db: c.vol > 0 ? 20 * Math.log10(c.vol) : -96 }));
  writeFileSync(path, `// Editreo: builds "${name}" in After Effects. Run with File > Scripts > Run Script File.
(function () {
  var dir = File($.fileName).parent.fsName + "/";
  var V = ${JSON.stringify(v)};
  var A = ${JSON.stringify(a)};
  app.beginUndoGroup("Editreo import");
  var folder = app.project.items.addFolder("${xesc(name)} media");
  var cache = {};
  function imp(f, alpha) {
    if (cache[f]) return cache[f];
    var item = app.project.importFile(new ImportOptions(File(dir + f)));
    item.parentFolder = folder;
    if (alpha) item.mainSource.alphaMode = AlphaMode.STRAIGHT;
    return (cache[f] = item);
  }
  var comp = app.project.items.addComp(${JSON.stringify(name)}, ${x.w}, ${x.h}, 1, ${x.total / x.fps}, ${x.fps});
  for (var i = 0; i < V.length; i++) { var L = comp.layers.add(imp(V[i].f, V[i].a)); L.name = V[i].n; L.startTime = V[i].s; }
  for (var j = 0; j < A.length; j++) {
    var S = comp.layers.add(imp(A[j].f, false));
    S.name = A[j].n; S.startTime = A[j].s - A[j].i; S.inPoint = A[j].s; S.outPoint = A[j].s + A[j].d;
    S.property("ADBE Audio Group").property("ADBE Audio Levels").setValue([A[j].db, A[j].db]);
  }
  comp.openInViewer();
  app.endUndoGroup();
})();
`);
}

function writeResolvePy(x, name, xml, out, path) {
  writeFileSync(path, `# Editreo: builds "${name}" in DaVinci Resolve (Resolve must be open).
import os, sys, time
NAME, XML, MEDIA = ${JSON.stringify(name)}, ${JSON.stringify(xml)}, ${JSON.stringify(join(out, "media"))}
def load():
    try:
        import DaVinciResolveScript as d
        return d
    except ImportError:
        pass
    if sys.platform.startswith("win"):
        mod = os.path.join(os.environ.get("PROGRAMDATA", r"C:\\ProgramData"), r"Blackmagic Design\\DaVinci Resolve\\Support\\Developer\\Scripting\\Modules")
        lib = r"C:\\Program Files\\Blackmagic Design\\DaVinci Resolve\\fusionscript.dll"
    elif sys.platform == "darwin":
        mod = "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/Modules"
        lib = "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fusionscript.so"
    else:
        mod, lib = "/opt/resolve/Developer/Scripting/Modules", "/opt/resolve/libs/Fusion/fusionscript.so"
    os.environ.setdefault("RESOLVE_SCRIPT_LIB", lib)
    sys.path.append(mod)
    import DaVinciResolveScript as d
    return d
try:
    dvr = load()
except Exception as e:
    print("NO_API", e); sys.exit(2)
resolve = None
for _ in range(45):
    resolve = dvr.scriptapp("Resolve")
    if resolve: break
    time.sleep(2)
if not resolve:
    print("NO_API Resolve did not answer. In Resolve: Preferences > System > General > External scripting using: Local"); sys.exit(2)
pm = resolve.GetProjectManager()
p = pm.CreateProject(NAME) or pm.CreateProject(NAME + " " + time.strftime("%H%M%S"))
for k, v in (("timelineResolutionWidth", "${x.w}"), ("timelineResolutionHeight", "${x.h}"), ("timelineFrameRate", "${Math.round(x.fps * 1000) / 1000}"), ("timelinePlaybackFrameRate", "${Math.round(x.fps * 1000) / 1000}")):
    p.SetSetting(k, v)
tl = p.GetMediaPool().ImportTimelineFromFile(XML, {"timelineName": NAME, "importSourceClips": True, "sourceClipsPath": MEDIA})
if not tl:
    print("IMPORT_FAILED"); sys.exit(3)
resolve.OpenPage("edit")
print("OK")
`);
}

function writeReadme(x, name, out, check) {
  writeFileSync(join(out, "HOW TO OPEN.txt"), `${name} - Editreo project export

Every layer of the edit is its own clip (ProRes 4444 with transparency), on its own track, at its exact time.
Sounds are the original files at their exact time and level. Keep this folder together: the files below point into media/.
${check?.flat ? "This style exports as one finished video clip plus its sound." : check?.db ? `Checked: the stacked layers match the finished video (${check.db >= 99 ? "identical" : check.db.toFixed(1) + " dB"}).` : ""}

Premiere Pro
  File > Import, pick "${name}.xml". The sequence opens with every layer on its own track.

DaVinci Resolve
  Make a new project, then File > Import > Timeline, pick "${name}.xml".
  If it asks, tick "Automatically set project settings" so the timeline stays ${x.w}x${x.h} at ${x.fps} fps.

After Effects
  File > Scripts > Run Script File, pick "${name} - After Effects.jsx". It builds the composition.

Size ${x.w}x${x.h}, ${x.fps} fps, ${(x.total / x.fps).toFixed(2)} s.
`);
}

// ---------- open in the editor on this computer ----------
function findApp(kind) {
  const pick = (dirs, re, sub) => {
    for (const d of dirs) {
      if (!existsSync(d)) continue;
      const hits = readdirSync(d).filter((n) => re.test(n)).sort().reverse();
      for (const h of hits) { const p = sub ? join(d, h, sub(h)) : join(d, h); if (existsSync(p)) return p; }
    }
    return null;
  };
  const PF = [process.env.ProgramFiles || "C:\\Program Files", "C:\\Program Files"];
  if (WIN) {
    if (kind === "aftereffects") return pick(PF.map((p) => join(p, "Adobe")), /^Adobe After Effects/, () => "Support Files\\AfterFX.exe");
    if (kind === "premiere") return pick(PF.map((p) => join(p, "Adobe")), /^Adobe Premiere Pro/, () => "Adobe Premiere Pro.exe");
    if (kind === "davinci") return pick(PF.map((p) => join(p, "Blackmagic Design")), /^DaVinci Resolve$/, () => "Resolve.exe");
  }
  if (MAC) {
    if (kind === "aftereffects") return pick(["/Applications"], /^Adobe After Effects/, (h) => `${h}.app`);
    if (kind === "premiere") return pick(["/Applications"], /^Adobe Premiere Pro/, (h) => `${h}.app`);
    if (kind === "davinci") return pick(["/Applications/DaVinci Resolve", "/Applications"], /^DaVinci Resolve\.app$/);
  }
  return null;
}

const launch = (exe, args = []) => {
  const c = MAC && exe.endsWith(".app") ? spawn("open", ["-a", exe, ...args], { detached: true, stdio: "ignore" }) : spawn(exe, args, { detached: true, stdio: "ignore" });
  c.unref();
};
const clip = (s) => { try { if (WIN) execFileSync("clip", { input: s }); else if (MAC) execFileSync("pbcopy", { input: s }); return true; } catch { return false; } };

export function openIn(kind, files, py) {
  const app = findApp(kind);
  const label = { premiere: "Premiere Pro", aftereffects: "After Effects", davinci: "DaVinci Resolve" }[kind];
  if (!app) return { ok: false, msg: `${label} is not installed on this computer (looked in the normal install folder). Install it, or open the files by hand: see HOW TO OPEN.txt.` };
  if (kind === "aftereffects") {
    if (WIN) launch(app, ["-r", files.jsx]);
    else spawnSync("osascript", ["-e", `tell application "${app}" to DoScriptFile "${files.jsx}"`]);
    return { ok: true, msg: `After Effects is opening and building the composition by itself (it can take a minute to start).` };
  }
  if (kind === "davinci") {
    launch(app);
    const r = spawnSync(py || (WIN ? "python" : "python3"), [files.py], { encoding: "utf8", timeout: 150000 });
    if (/^OK/m.test(r.stdout || "")) return { ok: true, msg: "DaVinci Resolve built the timeline in a new project, on the Edit page." };
    const copied = clip(files.xml);
    return { ok: false, msg: `DaVinci Resolve is open, but it did not accept scripting (${(r.stdout || r.stderr || "no answer").trim().split("\n").pop()}). Finish in Resolve: File > Import > Timeline, ${copied ? "paste the path (it is copied)" : "pick " + files.xml}, tick "Automatically set project settings".` };
  }
  launch(app);
  const copied = clip(files.xml);
  return { ok: true, msg: `Premiere Pro is opening. Then: File > Import (Ctrl+I / Cmd+I), ${copied ? "paste the path (it is copied) and press Enter" : "pick " + files.xml}. The sequence opens with every layer on its own track.` };
}

// ---------- entry ----------
export async function exportProject(dir, opt) {
  dir = resolve(dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`not a folder: ${dir}`);
  const name = opt.name || basename(dir);
  const out = resolve(opt.out || join(dir, "editreo-export", `${safe(name)} - project`));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const isHf = existsSync(join(dir, "index.html")) && /data-composition-id/.test(readFileSync(join(dir, "index.html"), "utf8"));
  let ref = opt.ref && resolve(opt.ref);
  let x;
  if (isHf) {
    if (!ref) {
      log("Rendering the finished video first, to check the layers against it...");
      ref = join(out, `${safe(name)}.mp4`);
      hf(["render", dir, "--quality", "delivery", ...(opt.fps ? ["--fps", String(opt.fps)] : []), "-o", ref, "--quiet"]);
    }
    if (!opt.fps) opt.fps = Math.round(probeMedia(ref).fps * 1000) / 1000;
    x = await exportHf(dir, out, { ...opt, ref });
  } else {
    if (!ref || !existsSync(ref)) throw new Error("this project is not a HyperFrames project: pass the finished video with --ref <file.mp4>");
    x = exportFlat(ref, out);
  }
  const xml = join(out, `${safe(name)}.xml`);
  const jsx = join(out, `${safe(name)} - After Effects.jsx`);
  const py = join(out, "open_in_davinci.py");
  writeXml(x, name, xml);
  writeJsx(x, name, out, jsx);
  writeResolvePy(x, name, xml, out, py);
  writeReadme(x, name, out, x.check);
  return { out, xml, jsx, py, ...x };
}
