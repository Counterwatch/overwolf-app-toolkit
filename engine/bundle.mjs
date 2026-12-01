// Understands the on-disk shape of an Overwolf "send logs" bundle: the platform
// files at the root and the per-app log folders under Apps/. Categorizes every
// file and picks the primary (non-Overwolf) app. Read-only filesystem access.
//
// An app that writes its own log (an ow-electron app: Overwolf keeps no log folder
// for it) hands over a FLAT log instead — one file, or a folder of loose log files,
// with no Apps/ layout and no platform traces. Those are read as the app's logs
// (`layout: "flat"`), under the app name the caller asked for.

import { readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";

/** @typedef {"platform-trace"|"crash"|"crash-dump"|"browser-crash"|"updater"|"perf"|"service"|"app-log"|"system-app-log"|"other"} FileCategory */

/**
 * @typedef {Object} BundleFile
 * @property {string} path      Absolute path.
 * @property {string} rel       Path relative to the bundle root.
 * @property {string} name      Base file name.
 * @property {number} size      Bytes.
 * @property {FileCategory} category
 * @property {string|null} app  Owning app folder name (under Apps/), else null.
 * @property {string|null} window  App window ("background", "auth", ...), else null.
 * @property {number|null} rotation Rotation index (0 = current, 1 = .1.log, ...).
 */

/** App folders that ship with Overwolf itself (not the developer's app). */
// Apps that ship with Overwolf itself (not the developer's app). Besides the
// "Overwolf …" prefix, several platform helpers have plain names.
// Single-source the GEP-provider arm so isGepProviderApp() and the system-app
// classifier share one pattern and can't drift.
const GEP_PROVIDER = "game ?events? ?provider";
const GEP_PROVIDER_RE = new RegExp(GEP_PROVIDER, "i");
const SYSTEM_APP_PREFIX = new RegExp(`^overwolf\\b|${GEP_PROVIDER}|launcher ?events? ?provider|remote configurations?`, "i");

/** True if an Apps/<name> folder is an Overwolf-provided app, not a developer app. */
export function isPlatformApp(name) {
  return SYSTEM_APP_PREFIX.test(String(name));
}

/** True for Overwolf's General GameEvents Provider specifically — the platform
 * app whose logs carry the GEP version (`[GEP] Running version X`). Shares its
 * pattern (GEP_PROVIDER) with SYSTEM_APP_PREFIX's GEP arm so they can't drift. */
export function isGepProviderApp(name) {
  return GEP_PROVIDER_RE.test(String(name ?? ""));
}

/** Recursively list files under a directory. */
function walk(root, dir = root, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(root, full, acc);
    } else if (ent.isFile()) {
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        /* ignore unreadable */
      }
      acc.push({ path: full, rel: relative(root, full), name: ent.name, size });
    }
  }
  return acc;
}

/** Parse "background.html.2.log" -> { window: "background", rotation: 2 }. */
function parseAppLogName(name) {
  const m = /^(?<window>.+?\.html)(?:\.(?<rot>\d+))?\.log$/i.exec(name);
  if (!m || !m.groups) return null;
  const window = m.groups.window.replace(/\.html$/i, "");
  const rotation = m.groups.rot ? Number(m.groups.rot) : 0;
  return { window, rotation };
}

/**
 * @param {string} rel
 * @param {string} name
 * @returns {{category: FileCategory, app: string|null, window: string|null, rotation: number|null}}
 */
function categorize(rel, name) {
  const parts = rel.split(/[\\/]/);
  const appsIdx = parts.findIndex((p) => p.toLowerCase() === "apps");
  if (appsIdx !== -1 && parts.length > appsIdx + 2) {
    const app = parts[appsIdx + 1];
    const log = parseAppLogName(name);
    const system = SYSTEM_APP_PREFIX.test(app);
    return {
      category: system ? "system-app-log" : "app-log",
      app,
      window: log?.window ?? null,
      rotation: log?.rotation ?? null,
    };
  }
  const lower = name.toLowerCase();
  /** @type {FileCategory} */
  let category = "other";
  if (/^(installer)?trace_.*\.log$/i.test(name)) category = "platform-trace";
  else if (lower === "crash.json" || lower === "exceptiondetails.txt") category = "crash";
  else if (/\.game\.html$/i.test(name)) category = "crash-dump";
  // CEF sub-process crash log written when a renderer/GPU process dies. Its
  // command line names the app+window (--owapp / --type=renderer) and it carries
  // the native fault (e.g. an SEHException in libcef). One per crashed process.
  else if (/^overwolfbrowsererror.*\.log$/i.test(name)) category = "browser-crash";
  else if (lower === "overwolfupdater.log") category = "updater";
  else if (lower === "overwolfperf.txt") category = "perf";
  else if (lower === "serviceinstall.log") category = "service";
  return { category, app: null, window: null, rotation: null };
}

/** The app name a flat log is filed under when the caller named none. */
export const FLAT_APP_FALLBACK = "app";

const FLAT_LOG_RE = /\.(log|txt)$/i;

/** "app.2.log" -> 2, "app.log" -> 0: a self-written log's rotation index. */
function flatRotation(name) {
  const m = /\.(\d+)\.(?:log|txt)$/i.exec(name);
  return m ? Number(m[1]) : 0;
}

/** List the input: every file under a directory, or the one file given. */
function listInput(path) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  if (st.isFile()) return [{ path, rel: basename(path), name: basename(path), size: st.size }];
  return walk(path);
}

/**
 * Build an inventory of a bundle directory, or of a flat log (one file or a folder of
 * loose log files with no Overwolf layout).
 * @param {string} dir
 * @param {{ flatApp?: string|null }} [opts]  flatApp: the app a flat log belongs to.
 * @returns {{ valid: boolean, layout: "overwolf"|"flat"|"unknown", root: string, files: BundleFile[], apps: {name: string, system: boolean, bytes: number, files: BundleFile[]}[], primaryApp: string|null }}
 */
export function readBundle(dir, opts = {}) {
  let files = listInput(dir).map((f) => ({ ...f, ...categorize(f.rel, f.name) }));

  // No Overwolf layout at all: a log the app wrote itself. Its loose log files are the
  // app's logs; anything else in the folder keeps its category.
  const overwolfLayout = files.some(
    (f) => f.category === "platform-trace" || f.category === "app-log" || f.category === "system-app-log",
  );
  const flatApp = opts.flatApp || FLAT_APP_FALLBACK;
  const flat = !overwolfLayout && files.some((f) => f.category === "other" && FLAT_LOG_RE.test(f.name));
  if (flat) {
    files = files.map((f) =>
      f.category === "other" && FLAT_LOG_RE.test(f.name)
        ? { ...f, category: /** @type {FileCategory} */ ("app-log"), app: flatApp, window: null, rotation: flatRotation(f.name) }
        : f,
    );
  }

  /** @type {Map<string, {name: string, system: boolean, bytes: number, files: BundleFile[]}>} */
  const appMap = new Map();
  for (const f of files) {
    if (!f.app) continue;
    const a = appMap.get(f.app) ?? {
      name: f.app,
      system: SYSTEM_APP_PREFIX.test(f.app),
      bytes: 0,
      files: [],
    };
    a.bytes += f.size;
    a.files.push(f);
    appMap.set(f.app, a);
  }
  const apps = [...appMap.values()];

  // The developer's app is the non-system app folder; if several, the largest.
  const primaryApp =
    apps
      .filter((a) => !a.system)
      .sort((a, b) => b.bytes - a.bytes)[0]?.name ?? null;

  // A plausible bundle has platform traces or app logs; a flat log is valid as one.
  const valid = overwolfLayout || flat;
  const layout = overwolfLayout ? "overwolf" : flat ? "flat" : "unknown";

  return { valid, layout, root: dir, files, apps, primaryApp };
}

/** Human label for a bundle file, used in reports. */
export function fileLabel(f) {
  // A flat log's file carries its app but sits in no Apps/ folder.
  if (f.app && /(^|[\\/])apps[\\/]/i.test(f.rel)) return `Apps/${f.app}/${f.name}`;
  return f.rel.split(sep).join("/") || basename(f.path);
}
