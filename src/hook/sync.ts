import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface HookInput {
  conversationId?: string;
  transcriptPath?: string;
  modelName?: string;
  hookEventName?: string;
  invocationNum?: number;
  toolCall?: {
    id?: string;
    name?: string;
  };
}

interface RawQuotaBucket {
  bucketId?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
}

interface RawQuotaGroup {
  displayName?: string;
  buckets?: RawQuotaBucket[];
}

interface TurnStartRecord {
  conversationId: string;
  startedAtMs: number;
  groupLabel: string;
  fiveHourFrac: number | null;
  weeklyFrac: number | null;
  startTotalTokens: number | null;
}

interface LastTurnQuota {
  conversationId: string;
  groupLabel: string;
  fiveHourDeltaPct: number;
  weeklyDeltaPct: number;
  fiveHourDeltaPermille: number;
  weeklyDeltaPermille: number;
  turnDeltaK: number;
  sessionTotalK: number;
  durationSec: number;
  updatedAt: string;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function roundPctMax(frac: number): number {
  // Preserve full API remainingFraction precision (up to 8 decimal places -> 6 decimals in %)
  // while eliminating IEEE-754 subtraction noise.
  return Math.round(frac * 1e8) / 1e6;
}

function getDataDir(): string {
  return (
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'antigravity-pet')
  );
}

function parseCliFlags(): { quiet: boolean; ifStaleSec: number } {
  let quiet = false;
  let ifStaleSec = 0;
  for (const arg of process.argv.slice(2)) {
    if (arg === '--quiet' || arg === '-q') {
      quiet = true;
    } else if (arg.startsWith('--if-stale=')) {
      const val = Number(arg.slice('--if-stale='.length));
      if (Number.isFinite(val) && val > 0) {
        ifStaleSec = val;
      }
    }
  }
  return { quiet, ifStaleSec };
}

function readTranscriptTotalTokens(transcriptPath: string, convId: string): number | null {
  let targetPath = transcriptPath;
  if (!targetPath || !fs.existsSync(targetPath)) {
    if (convId) {
      const candidate = path.join(
        os.homedir(),
        '.gemini',
        'antigravity',
        'brain',
        convId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (fs.existsSync(candidate)) targetPath = candidate;
    }
  }
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  try {
    const lines = fs.readFileSync(targetPath, 'utf-8').split(/\r?\n/);
    let total = 0;
    for (const line of lines) {
      if (!line.includes('"input_tokens"') && !line.includes('"output_tokens"')) continue;
      try {
        const obj = JSON.parse(line) as {
          input_tokens?: number;
          cache_read_tokens?: number;
          output_tokens?: number;
        };
        total +=
          Number(obj.input_tokens || 0) +
          Number(obj.cache_read_tokens || 0) +
          Number(obj.output_tokens || 0);
      } catch {
        // ignore partial line
      }
    }
    return total;
  } catch {
    return null;
  }
}

async function readStdinJson(skipStdin: boolean): Promise<HookInput> {
  if (skipStdin || process.stdin.isTTY) return {};
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => {
      try {
        resolve(raw.trim() ? (JSON.parse(raw) as HookInput) : {});
      } catch {
        resolve({});
      }
    });
    setTimeout(() => resolve({}), 600);
  });
}

async function fetchQuotaRaw(address: string, csrfToken: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(
      `http://${address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrfToken,
        },
        body: '{}',
        signal: controller.signal,
      },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as { response?: { groups?: RawQuotaGroup[] } };
    return data?.response?.groups ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchConversationTitles(
  address: string,
  csrfToken: string,
): Promise<Record<string, string> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(
      `http://${address}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify({ pageSize: 20, includeArchived: false }),
        signal: controller.signal,
      },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      conversations?: Array<{
        id?: string;
        annotations?: { title?: string };
        state?: { summary?: string };
      }>;
    };
    const map: Record<string, string> = {};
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

function pickGroupFractions(
  groups: RawQuotaGroup[] | null,
  modelName: string,
): { groupLabel: string; fiveHourFrac: number | null; weeklyFrac: number | null } | null {
  if (!groups || groups.length === 0) return null;
  const low = (modelName || '').toLowerCase();
  const want3p = low.includes('claude') || low.includes('gpt');
  const chosen =
    groups.find((g) => {
      const gl = (g.displayName || '').toLowerCase();
      const is3p = gl.includes('claude') || gl.includes('gpt');
      return want3p ? is3p : !is3p;
    }) ?? groups[0];

  let fiveHourFrac: number | null = null;
  let weeklyFrac: number | null = null;
  for (const b of chosen.buckets ?? []) {
    if (typeof b.remainingFraction !== 'number') continue;
    const win = (b.window || '').toLowerCase();
    const bid = (b.bucketId || '').toLowerCase();
    if (win === '5h' || bid.includes('5h')) fiveHourFrac = b.remainingFraction;
    else if (win === 'weekly' || bid.includes('weekly')) weeklyFrac = b.remainingFraction;
  }
  return {
    groupLabel: chosen.displayName?.trim() || 'Models',
    fiveHourFrac,
    weeklyFrac,
  };
}

function writeSnapshotAtomic(outPath: string, data: Record<string, unknown>) {
  try {
    const tmpPath = `${outPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, outPath);
  } catch {
    try {
      fs.writeFileSync(outPath, JSON.stringify(data, null, 2), 'utf-8');
    } catch {
      // ignore
    }
  }
}

async function main() {
  const { quiet, ifStaleSec } = parseCliFlags();
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const outPath = path.join(dataDir, 'live_snapshot.json');

  let prev: Record<string, unknown> = {};
  try {
    if (fs.existsSync(outPath)) {
      prev = JSON.parse(fs.readFileSync(outPath, 'utf-8')) as Record<string, unknown>;
    }
  } catch {
    prev = {};
  }

  // Fast throttle check for piggyback CLI mode (--if-stale=60): exit in <5ms if fresh!
  if (ifStaleSec > 0 && typeof prev.quotaUpdatedAt === 'string') {
    const lastMs = Date.parse(prev.quotaUpdatedAt);
    if (!Number.isNaN(lastMs) && Date.now() - lastMs < ifStaleSec * 1000) {
      if (!quiet) process.stdout.write('{}\n');
      return;
    }
  }

  const input = await readStdinJson(quiet || ifStaleSec > 0);
  const eventName = input.hookEventName || (quiet || ifStaleSec > 0 ? 'CliSync' : '');
  const convId = input.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || String(prev.conversationId || '');
  const modelName = input.modelName || String(prev.modelName || '');
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

  const existingTurnStart = (prev.turnStart as TurnStartRecord | null | undefined) ?? null;
  const prevRawGroups = (prev.rawGroups as RawQuotaGroup[] | null | undefined) ?? null;

  const skipPreFetch =
    eventName === 'PreInvocation' &&
    existingTurnStart &&
    existingTurnStart.conversationId === convId &&
    typeof input.invocationNum === 'number' &&
    input.invocationNum > 1;

  let rawGroups: RawQuotaGroup[] | null = null;
  let conversationTitles: Record<string, string> | null = null;

  if (address && csrf && !skipPreFetch) {
    if (eventName === 'PreInvocation') {
      rawGroups = await fetchQuotaRaw(address, csrf);
    } else {
      [rawGroups, conversationTitles] = await Promise.all([
        fetchQuotaRaw(address, csrf),
        fetchConversationTitles(address, csrf),
      ]);
    }
  }

  let turnStart: TurnStartRecord | null = existingTurnStart;
  let lastTurnQuota: LastTurnQuota | null =
    (prev.lastTurnQuota as LastTurnQuota | null | undefined) ?? null;
  const transcriptPathStr = String(input.transcriptPath || prev.transcriptPath || '');

  if (eventName === 'PreInvocation') {
    if (!turnStart || turnStart.conversationId !== convId) {
      const fracs = rawGroups ? pickGroupFractions(rawGroups, modelName) : null;
      const startTokens = readTranscriptTotalTokens(transcriptPathStr, convId);
      turnStart = {
        conversationId: convId,
        startedAtMs: Date.now(),
        groupLabel: fracs?.groupLabel || 'Models',
        fiveHourFrac: fracs?.fiveHourFrac ?? null,
        weeklyFrac: fracs?.weeklyFrac ?? null,
        startTotalTokens: startTokens,
      };
    }
  } else if (eventName === 'Stop' && turnStart) {
    const fracs = rawGroups ? pickGroupFractions(rawGroups, modelName) : null;
    const has5h = Boolean(fracs && turnStart.fiveHourFrac !== null && fracs.fiveHourFrac !== null);
    const hasWeek = Boolean(fracs && turnStart.weeklyFrac !== null && fracs.weeklyFrac !== null);
    const d5hFrac = has5h ? Math.max(0, turnStart.fiveHourFrac! - fracs!.fiveHourFrac!) : 0;
    const dWeekFrac = hasWeek ? Math.max(0, turnStart.weeklyFrac! - fracs!.weeklyFrac!) : 0;
    const endTokens = readTranscriptTotalTokens(transcriptPathStr, convId);
    const turnDeltaK =
      endTokens !== null && turnStart.startTotalTokens !== null
        ? round1(Math.max(0, endTokens - turnStart.startTotalTokens) / 1000)
        : 0;
    const sessionTotalK = endTokens !== null ? round1(endTokens / 1000) : 0;
    const durSec = Math.max(1, Math.round((Date.now() - turnStart.startedAtMs) / 1000));
    lastTurnQuota = {
      conversationId: convId,
      groupLabel: fracs?.groupLabel || turnStart.groupLabel || lastTurnQuota?.groupLabel || 'Models',
      fiveHourDeltaPct: has5h ? roundPctMax(d5hFrac) : (lastTurnQuota?.fiveHourDeltaPct ?? 0),
      weeklyDeltaPct: hasWeek ? roundPctMax(dWeekFrac) : (lastTurnQuota?.weeklyDeltaPct ?? 0),
      fiveHourDeltaPermille: has5h ? round3(d5hFrac * 1000) : (lastTurnQuota?.fiveHourDeltaPermille ?? 0),
      weeklyDeltaPermille: hasWeek ? round3(dWeekFrac * 1000) : (lastTurnQuota?.weeklyDeltaPermille ?? 0),
      turnDeltaK,
      sessionTotalK,
      durationSec: durSec,
      updatedAt: new Date().toISOString(),
    };
    turnStart = null;
  } else if (eventName === 'CliSync' && rawGroups && rawGroups.length > 0 && prevRawGroups) {
    // Compute exact full-precision % delta between previous real quota snapshot and this fresh snapshot!
    const prevFracs = pickGroupFractions(prevRawGroups, modelName);
    const curFracs = pickGroupFractions(rawGroups, modelName);
    if (prevFracs && curFracs) {
      const d5hFrac =
        prevFracs.fiveHourFrac !== null && curFracs.fiveHourFrac !== null
          ? Math.max(0, prevFracs.fiveHourFrac - curFracs.fiveHourFrac)
          : 0;
      const dWeekFrac =
        prevFracs.weeklyFrac !== null && curFracs.weeklyFrac !== null
          ? Math.max(0, prevFracs.weeklyFrac - curFracs.weeklyFrac)
          : 0;
      const prevQuotaMs =
        typeof prev.quotaUpdatedAt === 'string' ? Date.parse(prev.quotaUpdatedAt) : NaN;
      const durSec = !Number.isNaN(prevQuotaMs)
        ? Math.max(1, Math.round((Date.now() - prevQuotaMs) / 1000))
        : 1;
      if (d5hFrac > 0 || dWeekFrac > 0) {
        lastTurnQuota = {
          conversationId: convId,
          groupLabel: curFracs.groupLabel,
          fiveHourDeltaPct: roundPctMax(d5hFrac),
          weeklyDeltaPct: roundPctMax(dWeekFrac),
          fiveHourDeltaPermille: round3(d5hFrac * 1000),
          weeklyDeltaPermille: round3(dWeekFrac * 1000),
          turnDeltaK: lastTurnQuota?.turnDeltaK ?? 0,
          sessionTotalK: lastTurnQuota?.sessionTotalK ?? 0,
          durationSec: durSec,
          updatedAt: lastTurnQuota?.updatedAt || new Date().toISOString(),
        };
      }
    }
  }

  const prevTitles = (prev.conversationTitles as Record<string, string> | undefined) || {};
  const mergedTitles = conversationTitles
    ? { ...prevTitles, ...conversationTitles }
    : prevTitles;

  const nowIso = new Date().toISOString();
  const snapshot = {
    updatedAt: nowIso,
    quotaUpdatedAt: rawGroups && rawGroups.length > 0 ? nowIso : (prev.quotaUpdatedAt || ''),
    hookEventName: eventName,
    conversationId: convId,
    transcriptPath: transcriptPathStr,
    modelName,
    hasLsEnv: Boolean(address && csrf),
    rawGroups: rawGroups ?? prevRawGroups ?? null,
    conversationTitles: mergedTitles,
    turnStart,
    lastTurnQuota,
  };

  writeSnapshotAtomic(outPath, snapshot);

  if (!quiet) {
    process.stdout.write('{}\n');
  }
}

void main();
