import { mkdirSync, writeFileSync, unlinkSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".foo-needs-me", "status");
// Output tokens/sec for the current turn, from the session transcript (JSONL). Streamed chunks of one
// message share an id and carry growing usage, so keep the max per id. Subagent (sidechain) lines are skipped.
function tokensPerSec(path, turnStart) {
  if (!path) return undefined;
  try {
    const size = statSync(path).size, max = 4 * 1024 * 1024; // only the tail: transcripts get big
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(Math.min(size, max));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    closeSync(fd);
    const byId = new Map();
    let last = 0;
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes('"output_tokens"')) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const t = Date.parse(m.timestamp);
      if (m.isSidechain || m.type !== "assistant" || !(t >= turnStart - 1000)) continue;
      const n = m.message?.usage?.output_tokens || 0;
      const id = m.message?.id || m.uuid;
      byId.set(id, Math.max(byId.get(id) || 0, n));
      last = Math.max(last, t);
    }
    const tokens = [...byId.values()].reduce((a, b) => a + b, 0);
    const secs = (Math.max(last, Date.now()) - turnStart) / 1000;
    return tokens > 0 && secs >= 1 ? Math.round((tokens / secs) * 10) / 10 : undefined;
  } catch { return undefined; }
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  let e;
  try { e = JSON.parse(raw); } catch { return; }
  if (!e.session_id) return;
  const file = join(dir, `claude-${e.session_id}.json`);
  const ev = e.hook_event_name;
  // each subagent gets its own file, so parallel subagents never race on one file
  const subFile = e.agent_id ? join(dir, `sub-${e.session_id}-${e.agent_id}.json`) : null;
  if (ev === "SubagentStart" && subFile) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(subFile, JSON.stringify({ kind: "sub", session_id: e.session_id, agent_id: e.agent_id, agent_type: e.agent_type || "", since: Date.now(), updated: Date.now() }));
    } catch {}
    return;
  }
  if (ev === "SubagentStop") { if (subFile) { try { unlinkSync(subFile); } catch {} } return; } // orphan stops are harmless
  if (ev === "SessionEnd") {
    try { unlinkSync(file); } catch {}
    try {
      for (const f of readdirSync(dir)) if (f.startsWith(`sub-${e.session_id}-`)) { try { unlinkSync(join(dir, f)); } catch {} }
    } catch {}
    return;
  }
  let state, reason = "";
  switch (ev) {
    case "SessionStart":
    case "Stop":
      state = "idle"; // finished its turn
      break;
    case "UserPromptSubmit":
    case "PostToolUse": // also fires right after you approve a prompt
      state = "working";
      break;
    case "Notification": {
      const t = e.notification_type;
      if (t === "permission_prompt") { state = "blocked"; reason = "approve?"; }
      else if (t === "elicitation_dialog" || t === "elicitation_url_dialog") { state = "blocked"; reason = "has a question"; }
      else if (t === "idle_prompt") state = "idle";
      else if (!t) { state = /permission|approve/i.test(e.message || "") ? "blocked" : "idle"; reason = state === "blocked" ? "approve?" : ""; }
      else return; // auth_success etc: not a state change
      break;
    }
    default:
      return;
  }
  let since = Date.now();
  let prev = {};
  try {
    prev = JSON.parse(readFileSync(file, "utf8"));
    if (prev.state === state && (prev.reason || "") === reason) since = prev.since;
  } catch {}
  // token speed: output tokens of this turn / time spent so far. A turn starts at UserPromptSubmit.
  const turnStart = ev === "UserPromptSubmit" ? Date.now() : prev.turn_start || since;
  const tps = tokensPerSec(e.transcript_path, turnStart) ?? prev.tps;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ kind: "claude", id: e.session_id, cwd: e.cwd, state, reason, since, turn_start: turnStart, tps, updated: Date.now() }));
  } catch {}
});
