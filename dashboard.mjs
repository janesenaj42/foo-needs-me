import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";

const dir = join(homedir(), ".foo-needs-me", "status");
const STALE_MS = 12 * 3600 * 1000; // claude entries (no pid) expire after 12h without updates
const SUB_TTL_MS = 3600 * 1000;    // subagent entries that never got a SubagentStop expire after 1h
const PARK_MS = Number(process.env.PI_STATUS_PARK_MIN || 60) * 60000; // done for longer than this = "parked" (you moved on)
let hideParked = false; // press p to toggle
const ONCE = process.argv.includes("--once"); // print a single frame and exit
const TICK_ARG = process.argv.find((a) => a.startsWith("--tick="));

const c = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
const parked = (r, now = Date.now()) => r.state === "idle" && now - r.since > PARK_MS;
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
const fmt = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${m}m` : m ? `${m}m${s % 60}s` : `${s}s`;
};
const pad = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));

// cut a line (with ANSI colors) to w visible characters so it never wraps
function clip(line, w) {
  let out = "", vis = 0;
  for (let i = 0; i < line.length; ) {
    const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(line.slice(i));
    if (m) { out += m[0]; i += m[0].length; continue; }
    if (vis >= w - 1 && i < line.length - 1 && !/^(\x1b\[[0-9;]*[A-Za-z])*$/.test(line.slice(i))) return out + "…\x1b[0m";
    out += line[i++]; vis++;
  }
  return out;
}

// current output speed, only meaningful while the session is generating
const tpsOf = (r) => (r.state === "working" && r.tps > 0 ? r.tps : 0);

let rows = [];
let subs = [];
let fullNames = process.argv.includes("--full-names"); // e toggles: lift the name cap
// claude subagents link by session id; pi workers link by parent pid (nested workers roll up to the root pi)
function rootPid(sub) {
  let pp = sub.parent_pid;
  for (let i = 0; i < 10; i++) {
    const up = subs.find((x) => x.pid === pp);
    if (!up) break;
    pp = up.parent_pid;
  }
  return pp;
}
const subsOf = (r) =>
  subs.filter((x) => (x.session_id ? x.session_id === r.id : x.pid && r.pid && rootPid(x) === r.pid));

function load() {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch {}
  const out = [], subOut = [];
  const now = Date.now();
  for (const f of files) {
    const p = join(dir, f);
    try {
      const r = JSON.parse(readFileSync(p, "utf8"));
      if (r.kind === "sub") {
        const dead = r.pid ? !alive(r.pid) : now - r.updated > SUB_TTL_MS;
        if (dead) { try { unlinkSync(p); } catch {} } else subOut.push(r);
        continue;
      }
      const dead = r.pid ? !alive(r.pid) : now - r.updated > STALE_MS;
      if (dead) { try { unlinkSync(p); } catch {} continue; }
      out.push(r);
    } catch {}
  }
  // needs you, then freshly done (newest first), then working, then parked (done long ago, you moved on)
  const rank = (r) => (r.state === "blocked" ? 0 : r.state === "working" ? 2 : parked(r, now) ? 3 : 1);
  out.sort((a, b) => (rank(a) !== rank(b) ? rank(a) - rank(b) : rank(a) === 1 ? b.since - a.since : a.since - b.since));
  rows = out;
  subs = subOut;
}

const SPIN = ["|", "/", "-", "\\"];

// only "needs you" is urgent. done is calm, and fades to "parked" once you've clearly moved on.
function mood(r, waitedMs, tick) {
  if (r.state === "blocked") {
    return { face: Math.floor(tick / 2) % 2 ? "(!_!)" : "(!o!)", note: r.reason || "needs you", col: "1;33" };
  }
  if (r.state !== "idle") {
    return { face: "(-_-) " + SPIN[Math.floor(tick / 2) % 4], note: "busy", col: "36" };
  }
  if (waitedMs > PARK_MS) return { face: "(-.-)zZ", note: "parked", col: "2" };
  if (waitedMs > 2 * 60000) return { face: "(^_^)", note: "done", col: "32" };
  return { face: "\\(^o^)/", note: "just finished!", col: "1;32" };
}

function quip(blocked, fresh, total) {
  if (!total) return "nobody's home. enjoy it.";
  if (blocked) return blocked === 1 ? "one is stuck on you. unblock it first." : `${blocked} are stuck on you. unblock them first.`;
  if (fresh) return fresh === 1 ? "nothing urgent. one fresh result when you're free." : `nothing urgent. ${fresh} fresh results when you're free.`;
  return "nothing urgent. carry on.";
}

function frame(tick) {
  const now = Date.now();
  const blocked = rows.filter((r) => r.state === "blocked").length;
  const parkedN = rows.filter((r) => parked(r, now)).length;
  const fresh = rows.filter((r) => r.state === "idle").length - parkedN;
  const working = rows.length - blocked - fresh - parkedN;
  const barW = 24;
  const seg = (n) => (rows.length ? Math.round((n / rows.length) * barW) : 0);
  const bFill = seg(blocked); // the bar is only about what needs a response; done/parked stay out of it
  const bar = c("1;33", "#".repeat(bFill)) + c("2;36", ".".repeat(barW - bFill));
  const urgent = blocked ? c("1;33", `${blocked} need you`) : c("32", "nothing urgent");

  const L = [];
  L.push("  " + c("1;35", "~ who needs me? foo needs me. ~"));
  L.push("");
  L.push(
    `  agents ${c("1", rows.length)}   ${c("1;33", "needs you " + blocked)}   ${c("32", "done " + fresh)}   ${c("36", "working " + working)}   ${c("2", "parked " + parkedN)}`,
  );
  L.push(`  [${bar}] ${urgent}`);
  L.push("");
  // Layout fits the terminal: rows never wrap. Fixed columns take 27, the speed 9, the note 20 (14 when tight)
  // and the "+N subagents" tag 13. The project column gets what is left, capped at 32 unless f is on.
  const cols = process.stdout.columns || 120;
  const nameOf = (r) => basename(r.cwd) || r.cwd;
  const shown = rows.filter((r) => !(hideParked && parked(r, now)));
  let tagW = shown.some((r) => subsOf(r).length) ? 13 : 0;
  const longest = Math.max(22, ...shown.map((r) => nameOf(r).length));
  let noteW = 20;
  let tpsW = shown.some((r) => tpsOf(r)) ? 9 : 0; // "123 tok/s"
  if (cols - 1 - 27 - noteW - tagW - tpsW < 22) noteW = 14;
  if (cols - 1 - 27 - noteW - tagW - tpsW < 14) tagW = 0; // names matter more: drop the subagent tag when tight
  if (cols - 1 - 27 - noteW - tagW - tpsW < 14) tpsW = 0;  // ...then the speed
  const showTag = tagW > 0;
  const room = Math.max(8, cols - 1 - 27 - noteW - tagW - tpsW);
  const nameW = Math.min(longest, room, fullNames ? Infinity : 32);

  for (const r of rows) {
    if (hideParked && parked(r, now)) continue;
    const waited = now - r.since;
    const m = mood(r, waited, tick);
    const toolCol = r.kind === "claude" ? "38;5;208" : r.kind === "pi" ? "35" : "34"; // other tools: blue
    const tool = c(toolCol, pad(String(r.kind || "?"), 7));
    const n = showTag ? subsOf(r).length : 0;
    const line =
      c(m.col, pad(m.face, 8)) + " " + pad(nameOf(r), nameW) + " " + tool + " " +
      pad(fmt(waited), 7) + (tpsW ? c("2;36", pad(tpsOf(r) ? `${Math.round(tpsOf(r))} tok/s` : "", tpsW)) : "") + c(m.col === "36" ? "2" : m.col, n ? pad(m.note, noteW) : m.note) + (n ? c("33", `+${n} subagent${n > 1 ? "s" : ""}`) : "");
    L.push("  " + (m.col === "2" ? c("2", line.replace(/\x1b\[[0-9;]*m/g, "")) : line)); // parked rows fade out
    // f is on but the name still does not fit (narrow terminal): show it in full on its own line
    if (fullNames && nameOf(r).length > nameW) L.push("  " + c("2", " ".repeat(9) + "\u21b3 " + nameOf(r)));
  }
  if (hideParked && parkedN) L.push("  " + c("2", `(${parkedN} parked hidden)`));
  L.push("");
  L.push("  " + c("2", quip(blocked, fresh, rows.length)));
  L.push(c("2", "  q quit   p show/hide parked   f " + (fullNames ? "shorten names" : "full names")));
  const w = process.stdout.columns || 120;
  return L.map((l) => clip(l, w));
}

function draw(tick) {
  process.stdout.write("\x1b[H" + frame(tick).map((l) => l + "\x1b[K").join("\n") + "\n\x1b[J");
}

load();
if (ONCE) {
  if (process.argv.includes("--hide-parked")) hideParked = true;
  console.log(frame(TICK_ARG ? Number(TICK_ARG.slice(7)) : 0).join("\n"));
  process.exit(0);
}

const quit = () => { process.stdout.write("\x1b[?25h\x1b[?1049l"); process.exit(0); };
process.stdout.write("\x1b[?1049h\x1b[?25l");
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => {
    const k = String(d);
    if (k === "q" || k === "\x03") quit();
    if (k === "p") hideParked = !hideParked;
    if (k === "f") fullNames = !fullNames;
  });
}
process.on("SIGINT", quit);
let tick = 0;
draw(tick);
setInterval(() => {
  tick++;
  if (tick % 4 === 0) load(); // re-read status files 1x/s
  draw(tick);                 // redraw 4x/s (spinner)
}, 250);
