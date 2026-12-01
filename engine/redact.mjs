// PII masking for anything that might be shared outside the developer's machine
// (e.g. pasted into a support ticket). Replaces personal identifiers with stable
// placeholders so the same value maps to the same token throughout the output.
//
// This is best-effort defense-in-depth, not a guarantee. Always eyeball redacted
// text before sharing it.

/**
 * Ordered rules. Earlier rules win on overlapping matches (e.g. a JWT is caught
 * before a generic token). Each rule has a category used for placeholder names.
 * @type {{category: string, re: RegExp}[]}
 */
const RULES = [
  { category: "jwt", re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g },
  { category: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { category: "uuid", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  // Overwolf user identifiers, e.g. "OW_7f5a..." returned by getCurrentUser.
  { category: "userid", re: /\bOW_[A-Za-z0-9_-]{6,}\b/g },
  // BattleTag / Riot-style game handles: Name#1234. No spaces in the class — a space
  // would let the greedy match swallow preceding words before the "#NNNN".
  { category: "gamertag", re: /\b[A-Za-z][A-Za-z0-9._-]{1,30}#\d{3,6}\b/g },
  { category: "ip", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
];

// HTTP auth schemes and Windows/Unix home paths use a replacer that keeps a prefix.
const BEARER_RE = /\b(bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi;
const BASIC_RE = /\b(basic\s+)[A-Za-z0-9+/]{8,}=*/gi;
const WIN_HOME_RE = /([A-Za-z]:\\Users\\)[^\\/\r\n"']+/g;
const NIX_HOME_RE = /(\/(?:home|Users)\/)[^/\r\n"']+/g;

/**
 * JSON keys whose string value is a player's handle, in the names game APIs and apps
 * commonly use (compared case-insensitively, ignoring `_`). A handle is free text —
 * no pattern finds "ExamplePlayer" in "killed by ExamplePlayer" — so the redactor
 * LEARNS handles from these keys (and from Name#1234 tags) and masks every later
 * occurrence. A rule pack adds its app's own keys (`redactKeys`). Generic names like
 * `name` or `displayName` stay out: apps use them for heroes, maps and items too, and a
 * learned value is masked EVERYWHERE, so a non-handle key here blinds the report.
 */
export const HANDLE_KEYS = [
  "battleTag",
  "battlenetTag",
  "gamertag",
  "gamerTag",
  "playerName",
  "summonerName",
  "riotId",
  "nickname",
  "userName",
];

const normKey = (k) => String(k).toLowerCase().replace(/_/g, "");

// Values a handle-bearing key holds that are not anyone's handle.
const NOT_A_HANDLE = new Set(["null", "undefined", "unknown", "true", "false", "none", "n/a"]);
const MIN_HANDLE = 3;
const JSON_STRING_FIELD = /"([A-Za-z_$][\w$]*)"\s*:\s*"((?:[^"\\\n]|\\.){1,80})"/g;
const JSON_STRING_ARRAY_FIELD = /"([A-Za-z_$][\w$]*)"\s*:\s*\[((?:\s*"(?:[^"\\\n]|\\.){0,80}"\s*,?)+)\]/g;
const JSON_STRING = /"((?:[^"\\\n]|\\.){0,80})"/g;
const TAG_RE = /\b([A-Za-z][A-Za-z0-9._-]{1,30})#\d{3,6}\b/g;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A reusable redactor that keeps a consistent value→placeholder map.
 * @param {{ handleKeys?: string[] }} [opts]  handleKeys: extra handle-bearing JSON keys.
 */
export function createRedactor(opts = {}) {
  /** @type {Map<string, string>} */
  const seen = new Map();
  const counters = /** @type {Record<string, number>} */ ({});
  const handleKeys = new Set([...HANDLE_KEYS, ...(opts.handleKeys ?? [])].map(normKey));
  /** @type {Map<string, string>} lowercased learned handle → its placeholder */
  const learned = new Map();
  /** @type {RegExp|null} */
  let learnedRe = null;

  const placeholderFor = (category, value) => {
    const key = category + ":" + value.toLowerCase();
    const existing = seen.get(key);
    if (existing) return existing;
    counters[category] = (counters[category] ?? 0) + 1;
    const token = `<${category}#${counters[category]}>`;
    seen.set(key, token);
    return token;
  };

  /** Learn a handle, and its tag-less name, under one `<player#n>` placeholder. */
  const learnHandle = (raw) => {
    const value = raw.trim();
    const stem = value.replace(/#\d{3,6}$/, "").trim();
    if (stem.length < MIN_HANDLE || NOT_A_HANDLE.has(stem.toLowerCase())) return;
    if (/^[\d\s.:-]+$/.test(stem) || /^<[a-z]+#\d+>$/.test(stem)) return; // numbers, placeholders
    const token = learned.get(value.toLowerCase()) ?? learned.get(stem.toLowerCase()) ?? placeholderFor("player", stem);
    for (const v of [value, stem]) {
      if (!learned.has(v.toLowerCase())) {
        learned.set(v.toLowerCase(), token);
        learnedRe = null;
      }
    }
  };

  /**
   * Learn the player handles in a log's text — the values of handle-bearing JSON keys
   * and the names in Name#1234 tags — so `redact` masks them wherever they appear,
   * in free text included.
   * @param {string} text
   */
  const learnJsonString = (escaped) => {
    let value = escaped;
    try {
      value = JSON.parse(`"${escaped}"`);
    } catch {
      /* keep the raw text */
    }
    learnHandle(value);
  };

  const learn = (text) => {
    if (typeof text !== "string" || text.length === 0) return;
    for (const m of text.matchAll(JSON_STRING_FIELD)) {
      if (handleKeys.has(normKey(m[1]))) learnJsonString(m[2]);
    }
    // A key holding a list of handles: "playerNames":["A","B"].
    for (const m of text.matchAll(JSON_STRING_ARRAY_FIELD)) {
      if (!handleKeys.has(normKey(m[1]))) continue;
      for (const v of m[2].matchAll(JSON_STRING)) learnJsonString(v[1]);
    }
    for (const m of text.matchAll(TAG_RE)) learnHandle(m[0]);
  };

  /** One pass over the learned handles, longest first so a full tag beats its name. */
  const maskLearned = (input) => {
    if (learned.size === 0) return input;
    if (!learnedRe) {
      const alts = [...learned.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
      learnedRe = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alts.join("|")})(?![\\p{L}\\p{N}_])`, "giu");
    }
    return input.replace(learnedRe, (match) => learned.get(match.toLowerCase()) ?? match);
  };

  /** @param {string} input */
  const redact = (input) => {
    if (typeof input !== "string" || input.length === 0) return input;
    let out = maskLearned(input);
    for (const { category, re } of RULES) {
      out = out.replace(re, (match) => placeholderFor(category, match));
    }
    out = out.replace(BEARER_RE, (_m, prefix) => prefix + "<token>");
    out = out.replace(BASIC_RE, (_m, prefix) => prefix + "<token>");
    out = out.replace(WIN_HOME_RE, (_m, prefix) => prefix + "<user>");
    out = out.replace(NIX_HOME_RE, (_m, prefix) => prefix + "<user>");
    return out;
  };

  /** Deep-redact every string in a JSON-like value. */
  const redactDeep = (value) => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactDeep);
    if (value && typeof value === "object") {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
      return out;
    }
    return value;
  };

  return { redact, redactDeep, learn };
}

/** One-shot helpers for convenience. */
export function redactText(input) {
  return createRedactor().redact(input);
}
export function redactDeep(value) {
  return createRedactor().redactDeep(value);
}
