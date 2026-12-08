// Keeps the hub page's session times in line with the official Shiloh programme (shiloh2026.org),
// converted from West Africa Time to UK time, then rebuilds ./docs.
//
// Usage: node sync-times.js [--dry-run] [--track] [--from <site.json>]
//        node sync-times.js --live-check     after a push: waits until the live page matches ./docs
//   --dry-run  report what would change, write nothing
//   --track    for the scheduled job: needs a clean working tree, keeps .sync-times-state.json and
//              says when the job should stop (two days without a change, or the last synced session is over)
//   --from     read the programme from a saved copy of the site data instead of the network (testing)
//
// What it touches: the start times of the Tuesday evening, the Wed-Fri morning and evening sessions and the
// Saturday Impartation Service, plus the countdown and the calendar link. A session listed in PINNED keeps
// Lincoln's own confirmed time. The Shiloh Prayer Hour (5:00am), Specialised Classes (11:30am) and the Sunday
// services (WCI Lincoln's usual 9:20am and 11:15am) are local and never change here. Venues are not touched.
//
// Prints one JSON object. Exit codes: 0 done (see "changed"), 2 the official programme was not in the
// expected shape, 3 the page source was not in the expected shape, 4 working tree not clean (--track),
// 5 the live page did not match ./docs within three minutes (--live-check).
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = __dirname;
const SOURCE = path.join(root, "shiloh-2026-lincoln.html");
const STATE = path.join(root, ".sync-times-state.json");
const SITE_DATA = "https://shiloh2026.org/api/v1/site";
const STOP_AFTER_QUIET_MS = 48 * 36e5 - 30 * 6e4;      // two days, less the scheduler's start-up jitter
const args = process.argv.slice(2);
const DRY = args.includes("--dry-run"), TRACK = args.includes("--track");
const FROM = args.includes("--from") ? args[args.indexOf("--from") + 1] : "";

// Official session -> the page's day and block. UK date first, so a late-night WAT time cannot land on the wrong day.
const WANTED = [
  { date: "2026-12-08", title: "Opening Service",     day: "tue", block: "evening" },
  { date: "2026-12-09", title: "Hour of Visitation",  day: "wed", block: "morning" },
  { date: "2026-12-09", title: "Encounter Night",     day: "wed", block: "evening" },
  { date: "2026-12-10", title: "Hour of Visitation",  day: "thu", block: "morning" },
  { date: "2026-12-10", title: "Encounter Night",     day: "thu", block: "evening" },
  { date: "2026-12-11", title: "Hour of Visitation",  day: "fri", block: "morning" },
  { date: "2026-12-11", title: "Encounter Night",     day: "fri", block: "evening" },
  { date: "2026-12-12", title: "Impartation Service", day: "sat", block: "morning" }
];
const HOURS = { morning: [4, 10], evening: [15, 21] };   // UK start hours we accept without a person looking

// Lincoln's own start times, confirmed locally. A pinned session keeps this UK time whatever the official
// programme says, so the scheduled job does not move it back. Remove the line to follow the official time again.
const PINNED = [
  { date: "2026-12-08", title: "Opening Service",    at: "2026-12-08T17:00:00Z" },   // 5:00pm UK, confirmed 8 Dec
  // Wed to Fri, confirmed the evening of 8 Dec: Hour of Visitation 6:15am and Encounter Night 5:00pm UK time.
  // (The Shiloh Prayer Hour, 5:00am, is Lincoln's own and is not in the official programme at all.)
  { date: "2026-12-09", title: "Hour of Visitation", at: "2026-12-09T06:15:00Z" },
  { date: "2026-12-09", title: "Encounter Night",    at: "2026-12-09T17:00:00Z" },
  { date: "2026-12-10", title: "Hour of Visitation", at: "2026-12-10T06:15:00Z" },
  { date: "2026-12-10", title: "Encounter Night",    at: "2026-12-10T17:00:00Z" },
  { date: "2026-12-11", title: "Hour of Visitation", at: "2026-12-11T06:15:00Z" },
  { date: "2026-12-11", title: "Encounter Night",    at: "2026-12-11T17:00:00Z" }
];

function finish(code, out) { console.log(JSON.stringify(out, null, 2)); process.exit(code); }

const ukFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function uk(date) {
  const p = Object.fromEntries(ukFormat.formatToParts(date).map(x => [x.type, x.value]));
  const h = +p.hour, m = +p.minute;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: h, label: `${h % 12 || 12}:${String(m).padStart(2, "0")}${h < 12 ? "am" : "pm"}` };
}

async function officialSessions() {
  let data;
  if (FROM) data = JSON.parse(fs.readFileSync(FROM, "utf8"));
  else {
    const res = await fetch(SITE_DATA, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; programme-check)" }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("HTTP " + res.status + " from " + SITE_DATA);
    data = await res.json();
  }
  const list = data && data.locales && data.locales.en && data.locales.en.sessions;
  if (!Array.isArray(list)) throw new Error("no locales.en.sessions list in the site data");
  return list.map(s => ({ title: String(s.title || "").trim(), at: new Date(s.start) })).filter(s => !isNaN(s.at));
}

// Replace exactly one match, or stop: a miss means the page source no longer looks the way this script expects.
function swap(src, re, to, what) {
  const n = (src.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) || []).length;
  if (n !== 1) throw Object.assign(new Error(`${what}: expected one match in the page source, found ${n}`), { shape: true });
  return src.replace(re, to);
}

// After a push: GitHub Pages takes a minute or so, so poll until the live page is byte-for-byte the built one.
async function liveCheck() {
  const built = fs.readFileSync(path.join(root, "docs", "shiloh-2026", "index.html"), "utf8");
  const url = (built.match(/pageUrl:\s*"([^"]*)"/) || [])[1];
  if (!url) finish(3, { live: false, error: "no pageUrl in the built page" });
  for (let i = 0; i < 12; i++) {
    try {
      const res = await fetch(url + "?check=" + Date.now(), { headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(20000) });
      if (res.ok && (await res.text()) === built) finish(0, { live: true, url, waitedSeconds: i * 15 });
    } catch (e) { /* try again */ }
    await new Promise(r => setTimeout(r, 15000));
  }
  finish(5, { live: false, url, error: "the live page still differs from ./docs after three minutes" });
}

(async () => {
  if (args.includes("--live-check")) return liveCheck();
  const now = new Date();
  let state = null;
  if (TRACK) {
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" }).trim();
    if (dirty) finish(4, { changed: false, error: "working tree has uncommitted changes; nothing done", files: dirty.split("\n") });
    state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { startedAt: now.toISOString(), lastChangeAt: null, checks: 0 };
    if (state.stoppedAt) finish(0, { changed: false, stop: true, reason: state.stopReason, stoppedAt: state.stoppedAt });
  }

  // 1. the official programme, in UK time
  let times;
  try {
    const sessions = await officialSessions();
    times = WANTED.map(w => {
      const hits = sessions.filter(s => s.title === w.title && uk(s.at).date === w.date);
      if (hits.length !== 1) throw new Error(`expected one "${w.title}" on ${w.date} (UK date), found ${hits.length}`);
      const pin = PINNED.find(p => p.date === w.date && p.title === w.title);
      const at = pin ? new Date(pin.at) : hits[0].at;
      const t = uk(at), [lo, hi] = HOURS[w.block];
      if (t.hour < lo || t.hour > hi) throw new Error(`"${w.title}" on ${w.date} starts at ${t.label} UK time, outside the ${w.block} range this script accepts`);
      return { ...w, at, t: t.label, ...(pin ? { official: uk(hits[0].at).label } : {}) };
    });
  } catch (e) {
    finish(2, { changed: false, error: "official programme not usable: " + e.message });
  }

  // 2. the page source
  const before = fs.readFileSync(SOURCE, "utf8");
  let src = before;
  const changes = [];
  try {
    for (const w of times) {
      const day = new RegExp(`(\\{ key: "${w.day}", [^\\n]*items: \\[\\n)([\\s\\S]*?)(\\] \\})`);
      const m = src.match(day);
      if (!m) throw Object.assign(new Error(`day "${w.day}" not found in CONFIG.days`), { shape: true });
      const item = new RegExp(`(\\{ t: ")([^"]+)(", what: "[^"]*", sub: "[^"]*", block: "${w.block}" \\})`);
      const was = (m[2].match(item) || [])[2];
      const items = swap(m[2], item, `$1${w.t}$3`, `${w.day} ${w.block} session`);
      if (was !== w.t) changes.push(`${w.day} ${w.block}: ${was} -> ${w.t}`);
      src = src.replace(day, (all, a, b, c) => a + items + c);
    }
    const opening = times[0], sat = times[times.length - 1];
    const iso = opening.at.toISOString().replace(".000Z", "Z"), compact = iso.replace(/[-:]/g, "");
    src = swap(src, /(sub: "Saturday morning session, )[^"]*?( UK time")/, `$1${sat.t}$2`, "Saturday note");
    src = swap(src, /(\n  start: ")[^"]+(",)/, `$1${iso}$2`, "CONFIG.start");
    src = swap(src, /(<span id="cdWhen">Tue 8 Dec · )[^<]+(<\/span>)/, `$1${opening.t}$2`, "countdown label");
    src = swap(src, /(&dates=)\d{8}T\d{6}Z(\/20261213T140000Z)/, `$1${compact}$2`, "calendar link");
  } catch (e) {
    finish(e.shape ? 3 : 1, { changed: false, error: "page source not usable: " + e.message });
  }

  const changed = src !== before;
  const out = { changed, times: Object.fromEntries(times.map(w => [`${w.day} ${w.block}`, w.t])), changes };
  const pinned = times.filter(w => w.official);
  if (pinned.length) out.pinned = Object.fromEntries(pinned.map(w => [`${w.day} ${w.block}`, `${w.t} kept locally (official programme: ${w.official} UK time)`]));
  if (changed && !DRY) {
    fs.writeFileSync(SOURCE, src);
    execFileSync(process.execPath, [path.join(root, "build.js")], { cwd: root, stdio: "ignore" });
    out.built = true;
  }

  // 3. when the scheduled job should stop
  if (TRACK && !DRY) {
    state.checks += 1; state.lastCheckAt = now.toISOString();
    if (changed) state.lastChangeAt = now.toISOString();
    const since = new Date(state.lastChangeAt || state.startedAt);
    const lastSessionOver = now - times[times.length - 1].at > 3 * 36e5;
    if (!changed && now - since >= STOP_AFTER_QUIET_MS) state.stopReason = "no change in the official times for two days";
    else if (!changed && lastSessionOver) state.stopReason = "the last session this job follows (Saturday Impartation Service) is over";
    if (state.stopReason) { state.stoppedAt = now.toISOString(); out.stop = true; out.reason = state.stopReason; }
    out.checks = state.checks; out.quietSince = since.toISOString();
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
  }
  finish(0, out);
})().catch(e => finish(1, { changed: false, error: e.message }));
