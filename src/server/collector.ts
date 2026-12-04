import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface QuotaBucket {
  remainingPercent: number;
  resetIn: string;
}

export interface QuotaGroup {
  id: string;
  label: string;
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
}

export interface SessionUsage {
  conversationId: string;
  title: string;
  runState: string;
  totalK: number;
  inputK: number;
  cacheK: number;
  outputK: number;
  contextK: number;
  cacheHitPercent: number;
  turns: number;
  calls: number;
  activeModel: string;
}

export interface RecentSessionItem {
  id: string;
  title: string;
  updatedAgo: string;
}

export interface LastTurnQuota {
  conversationId: string;
  groupLabel: string;
  fiveHourDeltaPct: number;
  weeklyDeltaPct: number;
  fiveHourDeltaPermille?: number;
  weeklyDeltaPermille?: number;
  turnDeltaK?: number;
  sessionTotalK?: number;
  durationSec: number;
  updatedAt: string;
}

export interface LiveDataResult {
  connected: boolean;
  quotaSource: 'live' | 'unavailable';
  sessionSource: 'live' | 'unavailable';
  error: string;
  quotaGroups: QuotaGroup[];
  lastTurnQuota: LastTurnQuota | null;
  waitingForUser: boolean;
  session: SessionUsage | null;
  recentSessions: RecentSessionItem[];
  transcriptChanged: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function formatCountdown(isoTime?: string): string {
  if (!isoTime) return '—';
  const target = Date.parse(isoTime);
  if (Number.isNaN(target)) return '—';
  const diffSec = Math.max(0, Math.floor((target - Date.now()) / 1000));
  if (diffSec < 60) return '<1m';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatModelSlug(slug: string): string {
  if (!slug) return 'Unknown';
  return slug
    .split(/[-_]+/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ');
}

function getAppDataDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function getLsConfig(): { address: string; csrfToken: string } | null {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  if (!address || !csrfToken) return null;
  return { address, csrfToken };
}

async function fetchJsonPost(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs = 3500,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

interface RawQuotaBucket {
  bucketId?: string;
  displayName?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
}

interface RawQuotaGroup {
  displayName?: string;
  description?: string;
  buckets?: RawQuotaBucket[];
}

function getPluginDataDir(): string {
  for (const arg of process.argv) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  return (
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'antigravity-pet')
  );
}

interface PendingToolRecord {
  name?: string;
  startedAtMs?: number;
  conversationId?: string;
}

interface HookSnapshot {
  updatedAt?: string;
  conversationId?: string;
  transcriptPath?: string;
  modelName?: string;
  hasLsEnv?: boolean;
  pendingTool?: PendingToolRecord | null;
  rawGroups?: RawQuotaGroup[] | null;
  conversationTitles?: Record<string, string>;
  lastTurnQuota?: LastTurnQuota | null;
}

function readHookSnapshot(): HookSnapshot | null {
  try {
    const file = path.join(getPluginDataDir(), 'live_snapshot.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as HookSnapshot;
  } catch {
    return null;
  }
}

function parseRawQuotaGroups(rawGroups: RawQuotaGroup[]): QuotaGroup[] {
  const groups: QuotaGroup[] = [];
  for (const g of rawGroups) {
    const label = g.displayName?.trim() || 'Models';
    const buckets = g.buckets ?? [];
    let fiveHour: QuotaBucket | null = null;
    let weekly: QuotaBucket | null = null;

    for (const b of buckets) {
      if (typeof b.remainingFraction !== 'number') continue;
      const pct = Math.max(0, Math.min(100, Math.round(b.remainingFraction * 100)));
      const bucket: QuotaBucket = {
        remainingPercent: pct,
        resetIn: formatCountdown(b.resetTime),
      };
      const win = (b.window || '').toLowerCase();
      const bid = (b.bucketId || '').toLowerCase();
      if (win === '5h' || bid.includes('5h')) {
        fiveHour = bucket;
      } else if (win === 'weekly' || bid.includes('weekly')) {
        weekly = bucket;
      }
    }

    if (fiveHour || weekly) {
      groups.push({
        id: label.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        label,
        fiveHour,
        weekly,
      });
    }
  }
  return groups;
}

async function fetchQuotaSummary(ls: { address: string; csrfToken: string }): Promise<QuotaGroup[]> {
  const data = (await fetchJsonPost(
    `http://${ls.address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
    {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': ls.csrfToken,
    },
    {},
  )) as {
    response?: {
      groups?: RawQuotaGroup[];
    };
  };

  return parseRawQuotaGroups(data?.response?.groups ?? []);
}

interface ActiveConversationMeta {
  id: string;
  title: string;
  runState: string;
}

async function fetchActiveConversation(
  ls: { address: string; csrfToken: string },
): Promise<ActiveConversationMeta | null> {
  const data = (await fetchJsonPost(
    `http://${ls.address}/product.v1.ConversationService/ListConversations`,
    {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': ls.csrfToken,
    },
    { pageSize: 5, includeArchived: false },
  )) as {
    conversations?: Array<{
      id?: string;
      annotations?: { title?: string };
      state?: { summary?: string; runState?: string };
    }>;
  };

  const list = data?.conversations ?? [];
  if (list.length === 0) return null;

  const running = list.find((c) => c.state?.runState === 'RUN_STATE_RUNNING');
  const chosen = running ?? list[0];
  if (!chosen?.id) return null;

  return {
    id: chosen.id,
    title: chosen.annotations?.title || chosen.state?.summary?.slice(0, 32) || '当前会话',
    runState: chosen.state?.runState || 'RUN_STATE_IDLE',
  };
}

const titleCache = new Map<string, string>();

function formatAgo(mtimeMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return `${days}天前`;
}

function extractTitleFromTranscript(id: string, filePath: string): string {
  const cached = titleCache.get(id);
  if (cached) return cached;

  let title = `会话 ${id.slice(0, 8)}`;
  try {
    // Read only first 8KB to extract the first USER_INPUT quickly
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.toString('utf-8', 0, bytesRead);
    const lines = chunk.split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes('"USER_INPUT"')) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; content?: string };
        if (obj.type === 'USER_INPUT' && obj.content) {
          let text = obj.content;
          const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
          if (m && m[1]) {
            text = m[1];
          }
          text = text.replace(/\s+/g, ' ').trim();
          if (text) {
            title = text.length > 24 ? `${text.slice(0, 24)}…` : text;
            break;
          }
        }
      } catch {
        // first line might exceed 8KB; try regex fallback on raw chunk
        const m = line.match(/<USER_REQUEST>\\n([\s\S]*?)\\n<\/USER_REQUEST>/);
        if (m && m[1]) {
          const clean = m[1].replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
          if (clean) {
            title = clean.length > 24 ? `${clean.slice(0, 24)}…` : clean;
            break;
          }
        }
      }
    }
  } catch {
    // ignore
  }
  titleCache.set(id, title);
  return title;
}

function listRecentTranscriptsOnDisk(
  limit = 6,
): Array<{ id: string; filePath: string; mtimeMs: number; title: string }> {
  const brainDir = path.join(getAppDataDir(), 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const found: Array<{ id: string; filePath: string; mtimeMs: number }> = [];
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const transcriptPath = path.join(
        brainDir,
        ent.name,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      try {
        const st = fs.statSync(transcriptPath);
        found.push({ id: ent.name, filePath: transcriptPath, mtimeMs: st.mtimeMs });
      } catch {
        // skip
      }
    }
  } catch {
    return [];
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map((item) => ({
    ...item,
    title: extractTitleFromTranscript(item.id, item.filePath),
  }));
}

// Caching to minimize CPU and RPC overhead
let cachedTranscriptKey = '';
let cachedTranscriptUsage: Omit<SessionUsage, 'conversationId' | 'title' | 'runState'> | null =
  null;
let cachedQuotaGroups: QuotaGroup[] = [];
let lastQuotaFetchAt = 0;
const QUOTA_REFRESH_INTERVAL_MS = 30_000;

function parseTranscriptFile(filePath: string): {
  usage: Omit<SessionUsage, 'conversationId' | 'title' | 'runState'> | null;
  changed: boolean;
} {
  try {
    const st = fs.statSync(filePath);
    const key = `${filePath}|${st.size}|${st.mtimeMs}`;
    if (key === cachedTranscriptKey && cachedTranscriptUsage) {
      return { usage: cachedTranscriptUsage, changed: false };
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split(/\r?\n/);

    let inputTokens = 0;
    let cacheTokens = 0;
    let outputTokens = 0;
    let latestContextTokens = 0;
    let turns = 0;
    let calls = 0;
    let latestModel = '';

    for (const line of lines) {
      if (!line.trim()) continue;
      if (
        !line.includes('"USER_INPUT"') &&
        !line.includes('"input_tokens"') &&
        !line.includes('"output_tokens"')
      ) {
        continue;
      }
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          model?: string;
          input_tokens?: number;
          cache_read_tokens?: number;
          output_tokens?: number;
        };
        if (obj.type === 'USER_INPUT') {
          turns += 1;
        }
        if (
          typeof obj.input_tokens === 'number' ||
          typeof obj.output_tokens === 'number' ||
          typeof obj.cache_read_tokens === 'number'
        ) {
          const stepIn = Number(obj.input_tokens || 0);
          const stepCache = Number(obj.cache_read_tokens || 0);
          const stepOut = Number(obj.output_tokens || 0);
          inputTokens += stepIn;
          cacheTokens += stepCache;
          outputTokens += stepOut;
          if (stepIn + stepCache > 0) {
            latestContextTokens = stepIn + stepCache;
          }
          calls += 1;
          if (obj.model) {
            latestModel = obj.model;
          }
        }
      } catch {
        // ignore partial line
      }
    }

    const inputK = round1(inputTokens / 1000);
    const cacheK = round1(cacheTokens / 1000);
    const outputK = round1(outputTokens / 1000);
    const totalK = round1((inputTokens + cacheTokens + outputTokens) / 1000);
    const contextK = round1(latestContextTokens / 1000);
    const totalPrompt = inputTokens + cacheTokens;
    const cacheHitPercent =
      totalPrompt > 0 ? Math.round((cacheTokens / totalPrompt) * 100) : 0;

    const parsed = {
      totalK,
      inputK,
      cacheK,
      outputK,
      contextK,
      cacheHitPercent,
      turns,
      calls,
      activeModel: formatModelSlug(latestModel),
    };
    cachedTranscriptKey = key;
    cachedTranscriptUsage = parsed;
    return { usage: parsed, changed: true };
  } catch {
    return { usage: null, changed: false };
  }
}

export async function collectLiveData(
  forceQuota = false,
  selectedSessionId = 'auto',
): Promise<LiveDataResult> {
  const ls = getLsConfig();
  let quotaSource: 'live' | 'unavailable' = cachedQuotaGroups.length > 0 ? 'live' : 'unavailable';
  let sessionSource: 'live' | 'unavailable' = 'unavailable';
  let session: SessionUsage | null = null;
  let transcriptChanged = false;
  const errors: string[] = [];

  // 1. Scan recent sessions on disk + enrich with official titles from hook snapshot
  const snap = readHookSnapshot();
  const officialTitles = snap?.conversationTitles ?? {};
  const diskRecent = listRecentTranscriptsOnDisk(6).map((item) => ({
    ...item,
    title: officialTitles[item.id] || item.title,
  }));
  const recentSessions: RecentSessionItem[] = diskRecent.map((item) => ({
    id: item.id,
    title: item.title,
    updatedAgo: formatAgo(item.mtimeMs),
  }));

  let activeConv: ActiveConversationMeta | null = null;
  let transcriptPath = '';
  let convId = '';
  let convTitle = '';

  if (selectedSessionId && selectedSessionId !== 'auto') {
    const picked = diskRecent.find((item) => item.id === selectedSessionId);
    if (picked) {
      convId = picked.id;
      transcriptPath = picked.filePath;
      convTitle = picked.title;
    } else {
      const candidate = path.join(
        getAppDataDir(),
        'brain',
        selectedSessionId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (fs.existsSync(candidate)) {
        convId = selectedSessionId;
        transcriptPath = candidate;
        convTitle = extractTitleFromTranscript(selectedSessionId, candidate);
      }
    }
  }

  if (!transcriptPath && diskRecent.length > 0) {
    convId = diskRecent[0].id;
    transcriptPath = diskRecent[0].filePath;
    convTitle = diskRecent[0].title;
  }

  // Only call ListConversations in auto mode when forced or cache empty
  const needConvMeta =
    selectedSessionId === 'auto' && (forceQuota || !cachedTranscriptUsage || !transcriptPath);
  if (ls && needConvMeta) {
    try {
      activeConv = await fetchActiveConversation(ls);
      if (activeConv?.id) {
        const candidate = path.join(
          getAppDataDir(),
          'brain',
          activeConv.id,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        if (fs.existsSync(candidate)) {
          convId = activeConv.id;
          transcriptPath = candidate;
          convTitle = activeConv.title || extractTitleFromTranscript(activeConv.id, candidate);
        }
      }
    } catch (err) {
      errors.push(`会话列表获取失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (transcriptPath) {
    const { usage, changed } = parseTranscriptFile(transcriptPath);
    transcriptChanged = changed;
    if (usage) {
      sessionSource = 'live';
      session = {
        conversationId: convId,
        title: convTitle || activeConv?.title || '当前会话',
        runState: activeConv?.runState || 'RUN_STATE_IDLE',
        ...usage,
      };
    }
  }

  // 2. Smart quota resolution:
  //    (a) Direct RPC if LS env vars are present
  //    (b) Hook snapshot file written by official plugin lifecycle hook (hooks.json)
  const now = Date.now();
  const quotaStale = now - lastQuotaFetchAt >= QUOTA_REFRESH_INTERVAL_MS;
  if (ls) {
    if (forceQuota || transcriptChanged || quotaStale || cachedQuotaGroups.length === 0) {
      try {
        const fresh = await fetchQuotaSummary(ls);
        if (fresh.length > 0) {
          cachedQuotaGroups = fresh;
          lastQuotaFetchAt = now;
          quotaSource = 'live';
        }
      } catch (err) {
        errors.push(`配额获取失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    const snap = readHookSnapshot();
    if (snap?.rawGroups && snap.rawGroups.length > 0) {
      cachedQuotaGroups = parseRawQuotaGroups(snap.rawGroups);
      if (cachedQuotaGroups.length > 0) {
        quotaSource = 'live';
      }
    } else {
      errors.push(
        snap && snap.hasLsEnv === false
          ? 'Antigravity 未向插件进程暴露配额令牌（会话消耗仍实时统计）'
          : '等待下一轮对话触发钩子同步配额（会话消耗已实时连接）',
      );
    }
  }

  // Put the model group matching the active session first (Gemini vs Claude/GPT)
  const sortedGroups = [...cachedQuotaGroups];
  if (sortedGroups.length > 1 && session?.activeModel) {
    const low = session.activeModel.toLowerCase();
    const is3p = low.includes('claude') || low.includes('gpt');
    sortedGroups.sort((a, b) => {
      const aIs3p = a.label.toLowerCase().includes('claude') || a.label.toLowerCase().includes('gpt');
      const bIs3p = b.label.toLowerCase().includes('claude') || b.label.toLowerCase().includes('gpt');
      if (is3p) return aIs3p === bIs3p ? 0 : aIs3p ? -1 : 1;
      return aIs3p === bIs3p ? 0 : aIs3p ? 1 : -1;
    });
  }

  let waitingForUser = false;
  const pt = snap?.pendingTool;
  if (pt && typeof pt.startedAtMs === 'number') {
    const elapsed = Date.now() - pt.startedAtMs;
    if (elapsed >= 0 && elapsed < 10 * 60 * 1000) {
      if (pt.name === 'ask_question' || elapsed >= 4000) {
        waitingForUser = true;
      }
    }
  }

  return {
    connected: quotaSource === 'live' || sessionSource === 'live',
    quotaSource,
    sessionSource,
    error: errors.join('；'),
    quotaGroups: sortedGroups,
    lastTurnQuota: snap?.lastTurnQuota ?? null,
    waitingForUser,
    session,
    recentSessions,
    transcriptChanged,
  };
}
