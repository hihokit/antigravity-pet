var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/hook/sync.ts
var import_node_fs = __toESM(require("node:fs"));
var import_node_os = __toESM(require("node:os"));
var import_node_path = __toESM(require("node:path"));
function round1(n) {
  return Math.round(n * 10) / 10;
}
function round3(n) {
  return Math.round(n * 1e3) / 1e3;
}
function roundPctMax(frac) {
  return Math.round(frac * 1e8) / 1e6;
}
function getDataDir() {
  return process.env.PLUGIN_DATA || import_node_path.default.join(import_node_os.default.homedir(), ".gemini", "antigravity", "plugin_data", "antigravity-pet");
}
function parseCliFlags() {
  let quiet = false;
  let ifStaleSec = 0;
  for (const arg of process.argv.slice(2)) {
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
    } else if (arg.startsWith("--if-stale=")) {
      const val = Number(arg.slice("--if-stale=".length));
      if (Number.isFinite(val) && val > 0) {
        ifStaleSec = val;
      }
    }
  }
  return { quiet, ifStaleSec };
}
function readTranscriptTotalTokens(transcriptPath, convId) {
  let targetPath = transcriptPath;
  if (!targetPath || !import_node_fs.default.existsSync(targetPath)) {
    if (convId) {
      const candidate = import_node_path.default.join(
        import_node_os.default.homedir(),
        ".gemini",
        "antigravity",
        "brain",
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (import_node_fs.default.existsSync(candidate)) targetPath = candidate;
    }
  }
  if (!targetPath || !import_node_fs.default.existsSync(targetPath)) return null;
  try {
    const lines = import_node_fs.default.readFileSync(targetPath, "utf-8").split(/\r?\n/);
    let total = 0;
    for (const line of lines) {
      if (!line.includes('"input_tokens"') && !line.includes('"output_tokens"')) continue;
      try {
        const obj = JSON.parse(line);
        total += Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0) + Number(obj.output_tokens || 0);
      } catch {
      }
    }
    return total;
  } catch {
    return null;
  }
}
async function readStdinJson(skipStdin) {
  if (skipStdin || process.stdin.isTTY) return {};
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", () => {
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    setTimeout(() => resolve({}), 600);
  });
}
async function fetchQuotaRaw(address, csrfToken) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8e3);
  try {
    const resp = await fetch(
      `http://${address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": csrfToken
        },
        body: "{}",
        signal: controller.signal
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.response?.groups ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function fetchConversationTitles(address, csrfToken) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8e3);
  try {
    const resp = await fetch(
      `http://${address}/product.v1.ConversationService/ListConversations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken
        },
        body: JSON.stringify({ pageSize: 20, includeArchived: false }),
        signal: controller.signal
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const map = {};
    for (const c of data?.conversations ?? []) {
      if (c.id) {
        const t = c.annotations?.title?.trim() || c.state?.summary?.trim();
        if (t) map[c.id] = t;
      }
    }
    return map;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
function pickGroupFractions(groups, modelName) {
  if (!groups || groups.length === 0) return null;
  const low = (modelName || "").toLowerCase();
  const want3p = low.includes("claude") || low.includes("gpt");
  const chosen = groups.find((g) => {
    const gl = (g.displayName || "").toLowerCase();
    const is3p = gl.includes("claude") || gl.includes("gpt");
    return want3p ? is3p : !is3p;
  }) ?? groups[0];
  let fiveHourFrac = null;
  let weeklyFrac = null;
  for (const b of chosen.buckets ?? []) {
    if (typeof b.remainingFraction !== "number") continue;
    const win = (b.window || "").toLowerCase();
    const bid = (b.bucketId || "").toLowerCase();
    if (win === "5h" || bid.includes("5h")) fiveHourFrac = b.remainingFraction;
    else if (win === "weekly" || bid.includes("weekly")) weeklyFrac = b.remainingFraction;
  }
  return {
    groupLabel: chosen.displayName?.trim() || "Models",
    fiveHourFrac,
    weeklyFrac
  };
}
function writeSnapshotAtomic(outPath, data) {
  try {
    const tmpPath = `${outPath}.tmp`;
    import_node_fs.default.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    import_node_fs.default.renameSync(tmpPath, outPath);
  } catch {
    try {
      import_node_fs.default.writeFileSync(outPath, JSON.stringify(data, null, 2), "utf-8");
    } catch {
    }
  }
}
async function main() {
  const { quiet, ifStaleSec } = parseCliFlags();
  const dataDir = getDataDir();
  import_node_fs.default.mkdirSync(dataDir, { recursive: true });
  const outPath = import_node_path.default.join(dataDir, "live_snapshot.json");
  let prev = {};
  try {
    if (import_node_fs.default.existsSync(outPath)) {
      prev = JSON.parse(import_node_fs.default.readFileSync(outPath, "utf-8"));
    }
  } catch {
    prev = {};
  }
  if (ifStaleSec > 0 && typeof prev.quotaUpdatedAt === "string") {
    const lastMs = Date.parse(prev.quotaUpdatedAt);
    if (!Number.isNaN(lastMs) && Date.now() - lastMs < ifStaleSec * 1e3) {
      if (!quiet) process.stdout.write("{}\n");
      return;
    }
  }
  const input = await readStdinJson(quiet || ifStaleSec > 0);
  const eventName = input.hookEventName || (quiet || ifStaleSec > 0 ? "CliSync" : "");
  const convId = input.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || String(prev.conversationId || "");
  const modelName = input.modelName || String(prev.modelName || "");
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || "";
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  const existingTurnStart = prev.turnStart ?? null;
  const prevRawGroups = prev.rawGroups ?? null;
  const skipPreFetch = eventName === "PreInvocation" && existingTurnStart && existingTurnStart.conversationId === convId && typeof input.invocationNum === "number" && input.invocationNum > 1;
  let rawGroups = null;
  let conversationTitles = null;
  if (address && csrf && !skipPreFetch) {
    if (eventName === "PreInvocation") {
      rawGroups = await fetchQuotaRaw(address, csrf);
    } else {
      [rawGroups, conversationTitles] = await Promise.all([
        fetchQuotaRaw(address, csrf),
        fetchConversationTitles(address, csrf)
      ]);
    }
  }
  let turnStart = existingTurnStart;
  let lastTurnQuota = prev.lastTurnQuota ?? null;
  const transcriptPathStr = String(input.transcriptPath || prev.transcriptPath || "");
  if (eventName === "PreInvocation") {
    if (!turnStart || turnStart.conversationId !== convId) {
      const fracs = rawGroups ? pickGroupFractions(rawGroups, modelName) : null;
      const startTokens = readTranscriptTotalTokens(transcriptPathStr, convId);
      turnStart = {
        conversationId: convId,
        startedAtMs: Date.now(),
        groupLabel: fracs?.groupLabel || "Models",
        fiveHourFrac: fracs?.fiveHourFrac ?? null,
        weeklyFrac: fracs?.weeklyFrac ?? null,
        startTotalTokens: startTokens
      };
    }
  } else if (eventName === "Stop" && turnStart) {
    const fracs = rawGroups ? pickGroupFractions(rawGroups, modelName) : null;
    const has5h = Boolean(fracs && turnStart.fiveHourFrac !== null && fracs.fiveHourFrac !== null);
    const hasWeek = Boolean(fracs && turnStart.weeklyFrac !== null && fracs.weeklyFrac !== null);
    const d5hFrac = has5h ? Math.max(0, turnStart.fiveHourFrac - fracs.fiveHourFrac) : 0;
    const dWeekFrac = hasWeek ? Math.max(0, turnStart.weeklyFrac - fracs.weeklyFrac) : 0;
    const endTokens = readTranscriptTotalTokens(transcriptPathStr, convId);
    const turnDeltaK = endTokens !== null && turnStart.startTotalTokens !== null ? round1(Math.max(0, endTokens - turnStart.startTotalTokens) / 1e3) : 0;
    const sessionTotalK = endTokens !== null ? round1(endTokens / 1e3) : 0;
    const durSec = Math.max(1, Math.round((Date.now() - turnStart.startedAtMs) / 1e3));
    lastTurnQuota = {
      conversationId: convId,
      groupLabel: fracs?.groupLabel || turnStart.groupLabel || lastTurnQuota?.groupLabel || "Models",
      fiveHourDeltaPct: has5h ? roundPctMax(d5hFrac) : lastTurnQuota?.fiveHourDeltaPct ?? 0,
      weeklyDeltaPct: hasWeek ? roundPctMax(dWeekFrac) : lastTurnQuota?.weeklyDeltaPct ?? 0,
      fiveHourDeltaPermille: has5h ? round3(d5hFrac * 1e3) : lastTurnQuota?.fiveHourDeltaPermille ?? 0,
      weeklyDeltaPermille: hasWeek ? round3(dWeekFrac * 1e3) : lastTurnQuota?.weeklyDeltaPermille ?? 0,
      turnDeltaK,
      sessionTotalK,
      durationSec: durSec,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    turnStart = null;
  } else if (eventName === "CliSync" && rawGroups && rawGroups.length > 0 && prevRawGroups) {
    const prevFracs = pickGroupFractions(prevRawGroups, modelName);
    const curFracs = pickGroupFractions(rawGroups, modelName);
    if (prevFracs && curFracs) {
      const d5hFrac = prevFracs.fiveHourFrac !== null && curFracs.fiveHourFrac !== null ? Math.max(0, prevFracs.fiveHourFrac - curFracs.fiveHourFrac) : 0;
      const dWeekFrac = prevFracs.weeklyFrac !== null && curFracs.weeklyFrac !== null ? Math.max(0, prevFracs.weeklyFrac - curFracs.weeklyFrac) : 0;
      const prevQuotaMs = typeof prev.quotaUpdatedAt === "string" ? Date.parse(prev.quotaUpdatedAt) : NaN;
      const durSec = !Number.isNaN(prevQuotaMs) ? Math.max(1, Math.round((Date.now() - prevQuotaMs) / 1e3)) : 1;
      if (d5hFrac > 0 || dWeekFrac > 0) {
        lastTurnQuota = {
          conversationId: convId,
          groupLabel: curFracs.groupLabel,
          fiveHourDeltaPct: roundPctMax(d5hFrac),
          weeklyDeltaPct: roundPctMax(dWeekFrac),
          fiveHourDeltaPermille: round3(d5hFrac * 1e3),
          weeklyDeltaPermille: round3(dWeekFrac * 1e3),
          turnDeltaK: lastTurnQuota?.turnDeltaK ?? 0,
          sessionTotalK: lastTurnQuota?.sessionTotalK ?? 0,
          durationSec: durSec,
          updatedAt: lastTurnQuota?.updatedAt || (/* @__PURE__ */ new Date()).toISOString()
        };
      }
    }
  }
  const prevTitles = prev.conversationTitles || {};
  const mergedTitles = conversationTitles ? { ...prevTitles, ...conversationTitles } : prevTitles;
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const snapshot = {
    updatedAt: nowIso,
    quotaUpdatedAt: rawGroups && rawGroups.length > 0 ? nowIso : prev.quotaUpdatedAt || "",
    hookEventName: eventName,
    conversationId: convId,
    transcriptPath: transcriptPathStr,
    modelName,
    hasLsEnv: Boolean(address && csrf),
    rawGroups: rawGroups ?? prevRawGroups ?? null,
    conversationTitles: mergedTitles,
    turnStart,
    lastTurnQuota
  };
  writeSnapshotAtomic(outPath, snapshot);
  if (!quiet) {
    process.stdout.write("{}\n");
  }
}
void main();
