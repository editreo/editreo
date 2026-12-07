// Editreo without the plugin system: the fallback when Claude can't add the Editreo marketplace
// (no "Add marketplace" option, an admin policy, or a failed sync). Node 18+, no dependencies.
//   node scripts/install-local.mjs            install or update from this folder
//   node scripts/install-local.mjs --remove   take it out again
// It copies Editreo to ~/.editreo/app, adds its skills as personal skills (~/.claude/skills/editreo-<name>,
// so the commands are /editreo-<name> instead of /editreo:<name>) and adds its hooks to ~/.claude/settings.json.
// Safe to run again: it replaces only what it added before, and backs up settings.json first.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const HOME = process.env.EDITREO_HOME || join(homedir(), ".editreo");
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const APP = join(HOME, "app"), SKILLS = join(CLAUDE, "skills"), SETTINGS = join(CLAUDE, "settings.json");
const MARK = ".editreo-local"; // marks the skill folders this script made, so updates and --remove touch only those
const slash = (p) => p.replace(/\\/g, "/");
const ours = (h) => JSON.stringify(h).includes(slash(APP));
const remove = process.argv.includes("--remove");

// 1. settings.json first: if it can't be read as JSON, stop before changing anything
let settings = {};
if (existsSync(SETTINGS)) {
  const raw = readFileSync(SETTINGS, "utf8");
  try { settings = raw.trim() ? JSON.parse(raw) : {}; }
  catch { console.error(`ERROR: ${SETTINGS} is not valid JSON, so Editreo left it alone. Fix or remove that file, then run this again.`); process.exit(1); }
  writeFileSync(SETTINGS + ".editreo-backup", raw);
}

// 2. the app copy (skip when running from it, e.g. a re-run after an update was copied in)
if (!remove && slash(SRC) !== slash(APP)) {
  rmSync(APP, { recursive: true, force: true });
  cpSync(SRC, APP, { recursive: true, filter: (p) => !/[\\/](\.git|node_modules)$/.test(p) });
}

// 3. personal skills: same files, /editreo:<name> becomes /editreo-<name>
mkdirSync(SKILLS, { recursive: true });
for (const d of readdirSync(SKILLS)) if (existsSync(join(SKILLS, d, MARK))) rmSync(join(SKILLS, d), { recursive: true, force: true });
const local = (s) => s.replace(/\/editreo:/g, "/editreo-");
if (!remove) {
  for (const d of readdirSync(join(APP, "skills"))) {
    const src = join(APP, "skills", d, "SKILL.md");
    if (!existsSync(src)) continue;
    const out = join(SKILLS, "editreo-" + d);
    mkdirSync(out, { recursive: true });
    writeFileSync(out + "/SKILL.md", local(readFileSync(src, "utf8")).replace(/^name:\s*(.+)$/m, "name: editreo-$1"));
    writeFileSync(join(out, MARK), "made by Editreo install-local.mjs\n");
  }
  for (const f of readdirSync(join(APP, "scripts"))) if (f.endsWith(".mjs")) writeFileSync(join(APP, "scripts", f), local(readFileSync(join(APP, "scripts", f), "utf8")));
}

// 4. hooks: drop the ones added before, add the plugin's hooks with this install's path
const hooks = settings.hooks || {};
for (const ev of Object.keys(hooks)) { hooks[ev] = hooks[ev].filter((h) => !ours(h)); if (!hooks[ev].length) delete hooks[ev]; }
if (!remove) {
  const plug = JSON.parse(readFileSync(join(APP, "hooks", "hooks.json"), "utf8")).hooks;
  for (const [ev, list] of Object.entries(JSON.parse(JSON.stringify(plug).replaceAll("${CLAUDE_PLUGIN_ROOT}", slash(APP))))) (hooks[ev] ||= []).push(...list);
}
if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
mkdirSync(CLAUDE, { recursive: true });
writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + "\n");
// Windows can hold the folder for a moment after a tool ran from it: retry, and say so instead of crashing
if (remove) try { rmSync(APP, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch { console.error(`Could not delete ${APP} (in use). Close the Claude app and delete that folder by hand.`); }

console.log(remove ? "Editreo local install removed." : [
  `Editreo installed in ${APP}`,
  `Skills: ${readdirSync(SKILLS).filter((d) => d.startsWith("editreo-")).length} in ${SKILLS} (commands start with /editreo-)`,
  `Hooks added to ${SETTINGS} (backup: settings.json.editreo-backup)`,
  "Next: close and reopen the Claude app, open a new Code session, then send /editreo-setup.",
].join("\n"));
