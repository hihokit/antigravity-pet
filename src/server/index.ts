import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  collectLiveData,
  type LastTurnQuota,
  type QuotaGroup,
  type RecentSessionItem,
  type SessionUsage,
} from './collector.js';

const APP_URI = 'ui://antigravity-pet/app.html';

interface PetState {
  isMock: boolean;
  dataStatus: 'live' | 'partial' | 'mock';
  dataNote: string;
  mood: 'happy' | 'chill' | 'hungry' | 'exhausted';
  speech: string;
  speechDurationSec: number;
  petsCount: number;
  floatingOpen: boolean;
  dockMode: boolean;
  skinMode: 'auto' | 'ufo' | 'moon' | 'cloud' | 'cloud2' | 'sleepy' | 'holding';
  waitingForUser: boolean;
  floatingError: string;
  updatedAt: string;
  quotaGroups: QuotaGroup[];
  lastTurnQuota: LastTurnQuota | null;
  // Primary 5-hour & weekly quota mirrors for the floating pet HUD pill
  primaryFiveHourPercent: number;
  primaryFiveHourResetIn: string;
  primaryWeeklyPercent: number;
  selectedSessionId: string;
  recentSessions: RecentSessionItem[];
  session: SessionUsage;
}

const state: PetState = {
  isMock: true,
  dataStatus: 'mock',
  dataNote: '正在连接 Antigravity 实时数据…',
  mood: 'happy',
  speech: '正在连接 Antigravity 实时数据…',
  speechDurationSec: 3.5,
  petsCount: 0,
  floatingOpen: false,
  dockMode: true,
  skinMode: 'auto',
  waitingForUser: false,
  floatingError: '',
  updatedAt: new Date().toISOString(),
  quotaGroups: [],
  lastTurnQuota: null,
  primaryFiveHourPercent: 100,
  primaryFiveHourResetIn: '—',
  primaryWeeklyPercent: 100,
  selectedSessionId: 'auto',
  recentSessions: [],
  session: {
    conversationId: '',
    title: '当前会话',
    runState: 'RUN_STATE_IDLE',
    totalK: 0,
    inputK: 0,
    cacheK: 0,
    outputK: 0,
    contextK: 0,
    cacheHitPercent: 0,
    turns: 0,
    calls: 0,
    activeModel: 'Gemini',
  },
};

const POKE_LINES = [
  '喵呜～别戳太用力啦，星光会掉下来的！',
  '配额看着还稳，继续写代码吧 ✨',
  '呼噜呼噜…本喵正在实时帮你盯着 token 哦',
  '今天也要元气满满地写 bug…不对，修 bug！',
  '摸摸头 +1，感觉算力又充沛了一点点～',
];

const WAITING_LINES = [
  '老大，这里需要您操作一下呢',
  '捧杯热饮乖乖坐好，等老大下一步指令～',
  '小短腿晃呀晃…老大快来看看这边呀',
  '茶都泡好啦，老大什么时候发话呢？',
  '待命完毕！老大点一下就能继续冲啦 ✨',
];

function pickRandomWaitingLine(): string {
  return WAITING_LINES[Math.floor(Math.random() * WAITING_LINES.length)];
}

const VALID_SKINS = new Set(['auto', 'ufo', 'moon', 'cloud', 'cloud2', 'sleepy', 'holding']);
const SKIN_NAMES: Record<string, string> = {
  auto: '✨ 随心情自动切换',
  ufo: '🛸 星光小飞碟',
  moon: '🌙 发光弯月',
  cloud: '☁️ 趴云朵',
  cloud2: '☁️ 坐云朵',
  sleepy: '💤 抱枕打瞌睡',
  holding: '☕ 捧杯等操作',
};

let simulationOverrideUntil = 0;
let lastUiActivityAt = 0;
let lastSeenTurnUpdatedAt = '';

function computeMood(primaryPercent: number): PetState['mood'] {
  if (primaryPercent >= 60) return 'happy';
  if (primaryPercent >= 25) return 'chill';
  if (primaryPercent >= 10) return 'hungry';
  return 'exhausted';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function formatTokens(k: number): string {
  if (k >= 1000) {
    return `${(k / 1000).toFixed(2)}M`;
  }
  return `${k.toFixed(1)}k`;
}

// ---------------- Live Data Refresh ----------------
let activeRefreshPromise: Promise<void> | null = null;

async function refreshLiveData(force = false): Promise<void> {
  if (activeRefreshPromise) return activeRefreshPromise;
  if (!force && Date.now() < simulationOverrideUntil) return;
  activeRefreshPromise = (async () => {
    try {
      const prevTotalK = state.session.totalK;
      const prevConvId = state.session.conversationId;
      const prevFiveHourPct = state.primaryFiveHourPercent;

      const prevWaiting = state.waitingForUser;
      const live = await collectLiveData(force, state.selectedSessionId);
      state.recentSessions = live.recentSessions;
      state.lastTurnQuota = live.lastTurnQuota;
      state.waitingForUser = live.waitingForUser;

      if (live.quotaSource === 'live' && live.quotaGroups.length > 0) {
        state.quotaGroups = live.quotaGroups;
        const primaryGroup = live.quotaGroups[0];
        const primary5h = primaryGroup.fiveHour ?? primaryGroup.weekly;
        const primaryWeek = primaryGroup.weekly ?? primaryGroup.fiveHour;
        if (primary5h) {
          state.primaryFiveHourPercent = primary5h.remainingPercent;
          state.primaryFiveHourResetIn = primary5h.resetIn;
          state.mood = computeMood(primary5h.remainingPercent);
        }
        if (primaryWeek) {
          state.primaryWeeklyPercent = primaryWeek.remainingPercent;
        }
      }

      if (live.sessionSource === 'live' && live.session) {
        state.session = live.session;
      }

      if (live.quotaSource === 'live' && live.sessionSource === 'live') {
        state.isMock = false;
        state.dataStatus = 'live';
        state.dataNote = '已连接实时配额（5h/周）与会话日志';
      } else if (live.connected) {
        state.isMock = false;
        state.dataStatus = 'partial';
        state.dataNote =
          live.quotaSource === 'live'
            ? '已连接实时配额（等待会话日志）'
            : `已连接实时会话日志（${live.error || '配额接口未就绪'}）`;
      } else {
        state.dataStatus = 'mock';
        state.dataNote = live.error || '未检测到实时数据源';
      }

      // Generate organic pet speech:
      // 1) Whole-turn completion summary (persists ~4.5s on Stop hook)
      // 2) Per-substep incremental delta (~3.0s)
      const lt = live.lastTurnQuota;
      const isNewTurnEnd =
        Boolean(lt?.updatedAt) &&
        lt!.updatedAt !== lastSeenTurnUpdatedAt &&
        lastSeenTurnUpdatedAt !== '';
      if (lt?.updatedAt) {
        lastSeenTurnUpdatedAt = lt.updatedAt;
      }

      if (isNewTurnEnd && lt) {
        const turnUsed = lt.turnDeltaK ?? 0;
        const sessTot = lt.sessionTotalK || state.session.totalK;
        state.speech =
          turnUsed > 0
            ? `✨ 本轮完成！共耗 ${formatTokens(turnUsed)}（累计 ${formatTokens(sessTot)}）`
            : `✨ 本轮完成！本会话累计 ${formatTokens(sessTot)}`;
        state.speechDurationSec = 4.6;
      } else if (live.sessionSource === 'live' && live.session) {
        const sameConv = prevConvId && prevConvId === live.session.conversationId;
        const deltaK = round1(live.session.totalK - prevTotalK);

        if (state.waitingForUser && !prevWaiting) {
          state.speech = pickRandomWaitingLine();
          state.speechDurationSec = 4.5;
        } else if (sameConv && deltaK >= 0.2) {
          state.speech = `本步用了 +${formatTokens(deltaK)}，累计 ${formatTokens(live.session.totalK)} ✨`;
          state.speechDurationSec = 3.0;
        } else if (prevConvId !== live.session.conversationId && live.session.totalK > 0) {
          state.speech = `已锁定会话，累计 ${formatTokens(live.session.totalK)} · 缓存命中 ${live.session.cacheHitPercent}%`;
          state.speechDurationSec = 3.5;
        } else if (
          live.quotaSource === 'live' &&
          state.primaryFiveHourPercent !== prevFiveHourPct &&
          state.primaryFiveHourPercent < 20
        ) {
          state.speech = `注意哦，5小时配额只剩 ${state.primaryFiveHourPercent}% 啦`;
          state.speechDurationSec = 4.5;
        }
      }

      state.updatedAt = new Date().toISOString();
      syncFloatingState();
    } catch (err) {
      state.dataNote = `采集异常：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      activeRefreshPromise = null;
    }
  })();
  return activeRefreshPromise;
}

// ---------------- Floating Pet Child Process Manager ----------------
let floatingProc: ChildProcess | null = null;
let cachedPythonCmd: string | null = null;

function buildPythonEnv(pyExe: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  };
  if (path.isAbsolute(pyExe)) {
    const pyDir = path.dirname(pyExe);
    const extraDirs = [
      pyDir,
      path.join(pyDir, 'Scripts'),
      path.join(pyDir, 'Library', 'bin'),
      path.join(pyDir, 'Library', 'usr', 'bin'),
    ].filter((d) => fs.existsSync(d));
    if (extraDirs.length > 0) {
      env.PATH = `${extraDirs.join(path.delimiter)}${path.delimiter}${env.PATH || ''}`;
    }
  }
  return env;
}

function hasPySide6(pyExe: string): boolean {
  try {
    execFileSync(pyExe, ['-c', 'import PySide6'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
      env: buildPythonEnv(pyExe),
    });
    return true;
  } catch {
    return false;
  }
}

function resolvePythonWithPySide6(): string {
  if (cachedPythonCmd) return cachedPythonCmd;

  const candidates: string[] = [];
  const addCandidate = (p: string) => {
    const trimmed = p.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) return;
    // Skip Microsoft Store stub shim that only opens the Store
    if (trimmed.toLowerCase().includes('\\microsoft\\windowsapps\\')) return;
    if (!candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  // 1. Optional user override
  if (process.env.ANTIGRAVITY_PET_PYTHON) {
    addCandidate(process.env.ANTIGRAVITY_PET_PYTHON);
  }

  // 2. Active Conda / venv environment variables
  for (const envVar of ['CONDA_PREFIX', 'VIRTUAL_ENV']) {
    const base = process.env[envVar];
    if (base) {
      const py = path.join(base, 'python.exe');
      if (fs.existsSync(py)) addCandidate(py);
    }
  }

  // 3. All global python / python3 executables on PATH
  for (const bin of ['python', 'python3']) {
    try {
      const whereOut = execFileSync('where.exe', [bin], {
        encoding: 'utf-8',
        timeout: 3000,
        windowsHide: true,
      });
      for (const line of whereOut.split(/\r?\n/)) {
        if (line.trim() && fs.existsSync(line.trim())) {
          addCandidate(line);
        }
      }
    } catch {
      // ignore
    }
  }

  // 4. Windows Python Launcher (`py -0p`) registry list
  try {
    const pyList = execFileSync('py', ['-0p'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    for (const line of pyList.split(/\r?\n/)) {
      const m = line.match(/([A-Za-z]:\\[^\r\n]+python\.exe)/i);
      if (m && m[1] && fs.existsSync(m[1])) {
        addCandidate(m[1]);
      }
    }
  } catch {
    // ignore
  }

  // 5. Conda installations discovered via `where.exe conda` or common paths
  try {
    const condaOut = execFileSync('where.exe', ['conda'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    for (const line of condaOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const rootDir = path.resolve(path.dirname(trimmed), '..');
      const py = path.join(rootDir, 'python.exe');
      if (fs.existsSync(py)) addCandidate(py);
    }
  } catch {
    // ignore
  }

  const userProfile = process.env.USERPROFILE || '';
  const commonCondas = [
    path.join(userProfile, 'anaconda3', 'python.exe'),
    path.join(userProfile, 'miniconda3', 'python.exe'),
    path.join(userProfile, 'Anaconda3', 'python.exe'),
    path.join(userProfile, 'Miniconda3', 'python.exe'),
    'C:\\ProgramData\\anaconda3\\python.exe',
    'C:\\ProgramData\\miniconda3\\python.exe',
  ];
  for (const p of commonCondas) {
    if (p && fs.existsSync(p)) addCandidate(p);
  }

  addCandidate('python');

  for (const cand of candidates) {
    if (hasPySide6(cand)) {
      cachedPythonCmd = cand;
      return cand;
    }
  }
  return candidates[0] || 'python';
}

function sendToFloating(msg: Record<string, unknown>) {
  if (!floatingProc || !floatingProc.stdin || floatingProc.stdin.destroyed) return;
  try {
    floatingProc.stdin.write(JSON.stringify(msg) + '\n');
  } catch {
    // ignore broken pipe
  }
}

function syncFloatingState() {
  sendToFloating({ type: 'state', data: state });
}

function stopFloatingPet() {
  if (floatingProc) {
    try {
      sendToFloating({ type: 'command', action: 'quit' });
      const proc = floatingProc;
      setTimeout(() => {
        if (!proc.killed) {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        }
      }, 300);
    } catch {
      try {
        floatingProc.kill();
      } catch {
        // ignore
      }
    }
    floatingProc = null;
  }
  state.floatingOpen = false;
  state.speech = '悬浮小宠物已收起，随时可以再叫我出来～';
  state.updatedAt = new Date().toISOString();
}

function startFloatingPet() {
  if (floatingProc && !floatingProc.killed) {
    state.floatingOpen = true;
    syncFloatingState();
    return;
  }

  const pluginRoot = path.resolve(__dirname, '..');
  const scriptPath = path.join(__dirname, 'floating_pet.py');
  const imagePath = path.join(pluginRoot, 'assets', 'pet.png');
  const skinsDir = path.join(pluginRoot, 'assets', 'skins');
  const starPath = path.join(pluginRoot, 'assets', 'star.png');

  if (!fs.existsSync(scriptPath)) {
    state.floatingError = `找不到悬浮宠脚本：${scriptPath}`;
    state.floatingOpen = false;
    return;
  }

  const pyCmd = resolvePythonWithPySide6();
  const args = [
    scriptPath,
    '--image',
    imagePath,
    '--skins-dir',
    skinsDir,
    '--star',
    starPath,
    '--skin',
    state.skinMode,
  ];
  if (!state.dockMode) {
    args.push('--no-dock');
  }

  state.floatingError = '';
  try {
    const child = spawn(pyCmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildPythonEnv(pyCmd),
    });
    floatingProc = child;
    state.floatingOpen = true;
    state.speech = state.dockMode
      ? '悬浮小宠物已出动！已连接实时数据 🧲'
      : '悬浮小宠物已出动！自由桌面悬浮模式 ☁️';
    state.updatedAt = new Date().toISOString();

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'ready') {
            syncFloatingState();
          } else if (ev.type === 'poke') {
            state.petsCount += 1;
            state.speech =
              typeof ev.speech === 'string' && ev.speech
                ? ev.speech
                : POKE_LINES[state.petsCount % POKE_LINES.length];
            state.updatedAt = new Date().toISOString();
          } else if (ev.type === 'sim' && typeof ev.action === 'string') {
            applySimulationAction(ev.action);
          } else if (ev.type === 'skin' && typeof ev.skin === 'string') {
            applySimulationAction('set_skin', ev.skin);
          }
        } catch {
          // ignore non-json stdout
        }
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        const msg = chunk.toString('utf-8').trim();
        if (msg) {
          state.floatingError = msg.slice(0, 200);
        }
      });
    }

    child.on('error', (err) => {
      state.floatingError = `启动失败：${err.message}`;
      state.floatingOpen = false;
      floatingProc = null;
    });

    child.on('exit', () => {
      state.floatingOpen = false;
      floatingProc = null;
      state.updatedAt = new Date().toISOString();
    });

    syncFloatingState();
  } catch (err) {
    state.floatingError = `启动异常：${err instanceof Error ? err.message : String(err)}`;
    state.floatingOpen = false;
    floatingProc = null;
  }
}

process.on('exit', () => {
  if (floatingProc && !floatingProc.killed) {
    try {
      floatingProc.kill();
    } catch {
      // ignore
    }
  }
});
process.on('SIGINT', () => {
  stopFloatingPet();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopFloatingPet();
  process.exit(0);
});

function applySimulationAction(action: string, param?: string) {
  if (action === 'poke') {
    state.petsCount += 1;
    state.speech = POKE_LINES[state.petsCount % POKE_LINES.length];
  } else if (action === 'preset_full') {
    simulationOverrideUntil = Date.now() + 20_000;
    state.primaryFiveHourPercent = 86;
    if (state.quotaGroups[0]?.fiveHour) state.quotaGroups[0].fiveHour.remainingPercent = 86;
    state.mood = computeMood(86);
    state.speech = '（模拟预览）5h 配额满满！86%～';
  } else if (action === 'preset_low') {
    simulationOverrideUntil = Date.now() + 20_000;
    state.primaryFiveHourPercent = 18;
    if (state.quotaGroups[0]?.fiveHour) state.quotaGroups[0].fiveHour.remainingPercent = 18;
    state.mood = computeMood(18);
    state.speech = '（模拟预览）唔…5h 配额有点告急，省着点用呀';
  } else if (action === 'preset_empty') {
    simulationOverrideUntil = Date.now() + 20_000;
    state.primaryFiveHourPercent = 3;
    if (state.quotaGroups[0]?.fiveHour) state.quotaGroups[0].fiveHour.remainingPercent = 3;
    state.mood = computeMood(3);
    state.speech = '（模拟预览）5h 配额见底啦…等重置倒计时回来吧 Zzz';
  } else if (action === 'add_tokens') {
    simulationOverrideUntil = Date.now() + 20_000;
    state.session.inputK = round1(state.session.inputK + 2.8);
    state.session.cacheK = round1(state.session.cacheK + 1.4);
    state.session.outputK = round1(state.session.outputK + 1.0);
    state.session.totalK = round1(
      state.session.inputK + state.session.cacheK + state.session.outputK,
    );
    state.session.turns += 1;
    state.speech = `（模拟预览）吃掉 +5.2k，累计 ${state.session.totalK.toFixed(1)}k！`;
  } else if (action === 'toggle_float') {
    if (state.floatingOpen) {
      stopFloatingPet();
    } else {
      startFloatingPet();
    }
    return;
  } else if (action === 'toggle_dock') {
    state.dockMode = !state.dockMode;
    state.speech = state.dockMode
      ? '已开启 Antigravity 前台联动吸附 🧲'
      : '已切换为全局自由悬浮 ☁️';
    sendToFloating({ type: 'command', action: 'set_dock', enabled: state.dockMode });
  } else if (action === 'snap_corner') {
    state.dockMode = true;
    state.speech = '咻～悬浮小宠物已归位到窗口右下角！';
    sendToFloating({ type: 'command', action: 'snap_corner' });
  } else if (action === 'set_skin' && param && VALID_SKINS.has(param)) {
    state.skinMode = param as PetState['skinMode'];
    state.speech =
      param === 'holding'
        ? pickRandomWaitingLine()
        : `悬浮宠已切换为：${SKIN_NAMES[param] || param}`;
    sendToFloating({ type: 'command', action: 'set_skin', skin: param });
  }

  state.updatedAt = new Date().toISOString();
  syncFloatingState();
}

function loadAppHtml(): string {
  const customPath = process.env.ANTIGRAVITY_PET_HTML;
  const htmlPath = customPath || path.join(__dirname, 'app.html');
  return fs.readFileSync(htmlPath, 'utf-8');
}

function getSummaryText(): string {
  const primary = state.quotaGroups[0];
  const tag = state.dataStatus === 'live' ? '实时数据' : state.dataStatus === 'partial' ? '部分实时' : '演示数据';
  const quotaLine = primary
    ? `- ${primary.label}：5小时配额 ${primary.fiveHour?.remainingPercent ?? '—'}%（${primary.fiveHour?.resetIn ?? '—'}） / 周配额 ${primary.weekly?.remainingPercent ?? '—'}%（${primary.weekly?.resetIn ?? '—'}）`
    : '- 模型配额：暂无数据';
  return [
    `Gemini 小宠物（${tag}）`,
    `- 桌面悬浮宠：${state.floatingOpen ? (state.dockMode ? '运行中（吸附窗口）' : '运行中（自由悬浮）') : '未开启'}`,
    quotaLine,
    `- 本次会话消耗：${formatTokens(state.session.totalK)} tokens（输入 ${formatTokens(state.session.inputK)} / 缓存 ${formatTokens(state.session.cacheK)} / 输出 ${formatTokens(state.session.outputK)}）`,
    `- 当前上下文：${formatTokens(state.session.contextK)} ｜ 缓存命中率：${state.session.cacheHitPercent}%`,
  ].join('\n');
}

const server = new Server(
  { name: 'antigravity-pet', version: '0.3.0' },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Gemini 小宠物',
      description: 'Interactive Antigravity sidebar pet widget',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_pet',
      title: 'Gemini 小宠物',
      description: '打开 Gemini 小宠物面板，实时查看模型余额与千分制（k）单次会话 Token 消耗，并可召唤悬浮桌宠。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Gemini 小宠物' },
            { type: 'global', title: 'Gemini 小宠物' },
          ],
        },
      },
    },
    {
      name: 'toggle_floating_pet',
      title: '召唤或隐藏悬浮小宠物',
      description: '启动或关闭置顶透明悬浮小宠物窗口（支持吸附跟随 Antigravity 窗口）。',
      inputSchema: {
        type: 'object',
        properties: {
          show: {
            type: 'boolean',
            description: 'true 显示悬浮小宠物，false 隐藏；省略则切换当前状态。',
          },
        },
      },
    },
    {
      name: 'pet_get_status',
      title: 'Get pet status',
      description: 'Fetch live pet status, model quotas, and session token usage.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean' },
        },
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'pet_interact',
      title: 'Interact with pet',
      description: 'Trigger a pet interaction, skin switch, floating window control, or preview preset.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'poke',
              'preset_full',
              'preset_low',
              'preset_empty',
              'add_tokens',
              'toggle_float',
              'toggle_dock',
              'snap_corner',
              'set_skin',
              'select_session',
            ],
          },
          skin: {
            type: 'string',
            enum: ['auto', 'ufo', 'moon', 'cloud', 'cloud2', 'sleepy', 'holding'],
          },
          sessionId: {
            type: 'string',
          },
        },
        required: ['action'],
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === 'open_pet') {
    lastUiActivityAt = Date.now();
    simulationOverrideUntil = 0;
    await refreshLiveData(true);
    return {
      content: [{ type: 'text', text: getSummaryText() }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }

  if (name === 'pet_get_status') {
    lastUiActivityAt = Date.now();
    const force = Boolean((args as { force?: boolean } | undefined)?.force);
    if (force) {
      simulationOverrideUntil = 0;
    }
    await refreshLiveData(force);
    return {
      content: [{ type: 'text', text: getSummaryText() }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }

  if (name === 'toggle_floating_pet') {
    await refreshLiveData(false);
    const show = (args as { show?: boolean } | undefined)?.show;
    if (show === true) {
      startFloatingPet();
    } else if (show === false) {
      stopFloatingPet();
    } else {
      applySimulationAction('toggle_float');
    }
    return {
      content: [{ type: 'text', text: state.floatingError || getSummaryText() }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }

  if (name === 'pet_interact') {
    const parsed = args as { action?: string; skin?: string; sessionId?: string } | undefined;
    const action = parsed?.action ?? 'poke';
    if (action === 'select_session') {
      state.selectedSessionId = parsed?.sessionId || 'auto';
      simulationOverrideUntil = 0;
      await refreshLiveData(true);
      state.speech =
        state.selectedSessionId === 'auto'
          ? `已恢复自动跟随最新会话：${state.session.title}`
          : `已切换查看会话：${state.session.title}`;
      syncFloatingState();
    } else {
      applySimulationAction(action, parsed?.skin);
    }
    return {
      content: [{ type: 'text', text: state.floatingError || state.speech }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Idle-aware 2s lightweight check (0 CPU / 0 RPC when neither floating pet nor sidebar is active)
  const pollTimer = setInterval(() => {
    const uiActive = Date.now() - lastUiActivityAt < 15_000;
    if (state.floatingOpen || uiActive) {
      void refreshLiveData(false);
    }
  }, 2000);
  pollTimer.unref();
}

main().catch((err) => {
  console.error('antigravity-pet server error:', err);
  process.exit(1);
});
