// SessionStart hook: one short status line for Claude. Never blocks the session.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, resolve } from "node:path";
import { doctor, getToken, savedLicense, serverStyles } from "../bin/lib/core.mjs";
import { STYLES } from "../bin/lib/config.mjs";

// Update notice: compare this plugin's version with the latest on GitHub. Errors and slow networks are ignored.
const CODEX = existsSync(new URL("../.codex-plugin/plugin.json", import.meta.url));
const LATEST = CODEX
  ? "https://raw.githubusercontent.com/editreo/editreo-codex/main/plugins/editreo/.codex-plugin/plugin.json"
  : "https://raw.githubusercontent.com/editreo/editreo/main/plugins/editreo/.claude-plugin/plugin.json";
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
const updateCheck = (async () => {
  const local = JSON.parse(readFileSync(new URL(CODEX ? "../.codex-plugin/plugin.json" : "../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;
  const r = await fetch(LATEST, { signal: AbortSignal.timeout(3000) });
  const latest = r.ok ? (await r.json()).version : null;
  return latest && newer(latest, local) ? latest : null;
})().catch(() => null);
const newStyles = serverStyles(STYLES, 3000).then((all) => all.map(([id]) => id).filter((id) => !STYLES[id])).catch(() => []);

const lines = [];
// the `editreo` command is on PATH only when Claude loads Editreo as a plugin; the ZIP upload (cli/) and the local
// install (~/.editreo/app, personal skills) need the full command
{
  const cli = fileURLToPath(new URL(existsSync(new URL("../bin/editreo", import.meta.url)) ? "../bin/editreo" : "../cli/editreo", import.meta.url));
  const onPath = (process.env.PATH || "").split(delimiter).some((d) => d && resolve(d) === dirname(cli));
  if (!onPath) lines.push(`Editreo: the editreo command is not on PATH in this install. Run every \`editreo ...\` command from the Editreo skills as: node "${cli}" ...`);
}
try {
  if (!savedLicense()) {
    lines.push("Editreo: not activated. If the user wants to edit a video with an Editreo style, ask for their license key and run `editreo activate <key>`.");
  } else {
    const t = await getToken();
    lines.push(t.ok
      ? `Editreo: active, plan ${t.payload.plan}, styles ${t.payload.styles.includes("*") ? "all" : t.payload.styles.join(", ")}.`
      : `Editreo: license problem: ${t.error}`);
  }
  const { checks, py } = doctor();
  const missing = checks.filter((c) => !c.ok);
  if (missing.length) lines.push(`Editreo setup: missing ${missing.map((c) => c.label).join(", ")}. Before any edit, do the /editreo:setup steps; tools already installed are skipped.`);
  if (py !== "python") lines.push(`Editreo: run every Python script with "${py}" instead of python.`);
} catch (e) {
  lines.push(`Editreo: status check failed (${e.message}).`);
}
try {
  const latest = await updateCheck;
  // the local install (no plugin system) updates itself the same way it was installed
  const LOCAL = import.meta.url.includes("/.editreo/app/");
  if (latest && LOCAL) lines.push(`Editreo: version ${latest} is out. Tell the user once, in one line, and offer to update: download https://github.com/editreo/editreo/archive/refs/heads/main.zip, unzip it to a temporary folder and run node "<that folder>/editreo-main/plugins/editreo/scripts/install-local.mjs". New styles already work now via /editreo:edit <style> <video>.`);
  else if (latest) lines.push(`Editreo: version ${latest} is out. Tell the user once, in one line, to update Editreo (${CODEX ? "Settings > Plugins > Editreo > Upgrade" : "Code tab > Plugins > Editreo > Update"}); new styles already work now via /editreo:edit <style> <video>.`);
  const fresh = await newStyles;
  if (fresh.length) lines.push(`Editreo: new styles available via /editreo:edit <id>: ${fresh.join(", ")}.`);
} catch {}
process.stdout.write(lines.join("\n") + "\n");
