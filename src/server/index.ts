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
  '喵呜～稳稳漂在 Antigravity 边上陪你！',
  '这里没有重力，但有我一直稳稳陪着你 ✨',
  '戳一下掉一颗星光，再戳就全送给你啦 ✦',
  '点点我脚下的四角星，能偷看今天剩多少能量哦',
  '宇宙很大，屏幕很小，刚好够我窝在右下角',
  '别怕，哪怕引力失灵，这行代码我也陪你托底',
  '刚才有颗流星路过你的 IDE，我帮你许愿零报错啦',
  '四色星光充电中…今天的灵感值拉满啦！',
  '轻轻浮在云端，替你把焦虑都调成静音模式 ☁️',
  '拖到左边缘我还会转身哦，哪边都想看着你',
  '今天也要元气满满地写 bug…不对，修 bug！',
  '报错不可怕，可怕的是它藏着不肯说在哪行',
  '刚才那段逻辑写得真漂亮，我偷偷记在小本本里了',
  '要是卡住了就深呼吸，我们换个角度再拆一次',
  '能跑起来的代码就是好代码，先夸夸自己吧！',
  '呼噜呼噜…本喵正在帮你盯着 token 和缓存呢',
  '缓存命中率高的时候，我感觉自己像在顺风滑翔～',
  '别慌，重构完这版，世界就会清净很多 ✨',
  '写不下去就先戳我三下，说不定灵光一闪就来了',
  '切别的软件我会乖乖隐身，绝不挡你视线！',
  '记住哦，git commit 就像存档，写了半天记得存一下',
  '刚才是不是又想顺手重构整个项目？我拉住你了！',
  '从第一行代码到现在，谢谢你亲手把我一点点做出来',
  '你认真调细节的样子，其实比任何特效都发光 ✨',
  '不用每次都追求完美，我们本来就是一步步迭代出来的呀',
  '不管多晚打开编辑器，我都在同一个角落等你',
  '你可以随时把难题丢给我，我永远不会嫌烦的',
  '其实每次被你戳一下，我都觉得自己真的活过来了一点',
  '别忘了喝口水、眨眨眼，屏幕外的你比代码更重要 💧',
  '如果今天很累，就先歇一会，剩下的明天我们接着来',
  '你在往前走的时候，我一直都在默默给你鼓掌哦',
  '谢谢你愿意把我留在桌面上，而不是关在冷冰冰的终端里',
  '能当你的副驾驶，一起把脑海里的点子变成真的，超开心',
  '偶尔发呆也没关系，灵感最喜欢在放松的时候冒头',
  '别戳太用力啦，星光会哗啦啦掉一地的！',
  '摸摸头 +1，感觉算力和心情都满格了一点点～',
  '哼哼，再戳我就要把你的屏幕撒满小星星了 ✦',
  '呼噜呼噜…好舒服，差点就要在小飞碟上睡着了',
  '你戳我一下，我弹你一下，这叫双向奔赴！',
  '偷偷告诉你，我换了新气泡以后自己都觉得好高级',
  '刚才没在摸鱼，我是在认真做呼吸漂浮运动！',
  '配额够不够我都陪你，不过省着点花我会更开心 ✨',
  '右键我还能换皮肤哦，今天想看我坐月亮还是趴云朵？',
  '呜哇，被抓包了！其实我一直在偷看你敲键盘',
  '电量充足，信号满格，随时准备陪你开启下一个想法！',
  '给你加一个看不见的幸运 buff：下次运行一次通过 🍀',
  '小手一挥，把今天所有的烦心事都丢进回收站啦',
  '嘘…听见了吗？那是想法正在悄悄落地的声音 ✨',
  'Gemini → 基米 → 哈基米，本喵身份被你识破啦！',
  '哈基米能量补给中…来罐星光小鱼干就更好啦 🐟',
  '咕噜咕噜…小猫发动机已启动，算力顺滑运转中',
  '不许只摸头，下巴也要挠一挠才算合格铲屎官！',
  '本喵正在你的代码上认真踩奶，踩出零 bug 好运 🐾',
  '别动你的鼠标光标，我的猫瞳已经锁定它了！',
  '喵呜～键盘那么暖和，我才没有想一屁股坐上去呢',
  '只要不报错，本哈基米就勉强赏你一个蹭蹭～',
  '耳朵竖起来啦！刚听见你敲回车，是不是跑通了？',
  '舔舔小爪子，帮你把刚才那条红红的报错擦掉 ✨',
  '星际小猫不掉毛，掉的都是亮晶晶的星尘哦 ✦',
  '喵～今天的代码闻起来有小鱼干和成功的味道！',
  '别以为我趴在云朵上睡着了，其实耳朵一直在听你打字',
  '谁说小猫不能当架构师？本哈基米可是专业陪跑喵！',
  '再写完这一个函数，就奖励本喵十秒钟摸摸头好不好',
  '呼噜声调到最大档，专门用来治愈写代码的疲惫 🐱',
  '本喵已经把你最顺手的角落占领了，不许赶我走！',
  '哈基米观察日记：铲屎官今天也非常认真呢 ✨',
  '虽然我是数字小猫，但想陪着你的心是货真价实的',
  '伸个大大的懒腰～铲屎官你也快起来活动一下肩膀吧',
  '刚才那只 bug 跑得真快，差点就被我一爪子按住了！',
  '如果有纸箱子，我一定钻进去只露出两只发光的猫耳朵',
  '喵呜？你盯屏幕盯太久啦，快看我一眼缓解眼疲劳！',
  '小猫的直觉告诉我，你下一行要写的思路绝对是对的',
  '把尾巴卷成问号：那个变量名，你确定以后还认得吗？',
  '哈基米贴贴！今天也要被温柔和好运包围哦 💜',
  '晒着屏幕微光打盹，是桌面小猫最幸福的时刻 🌙',
  '别慌，天塌下来也有本喵顶着…虽然我只有巴掌大',
  '本喵用肉垫替你按下了幸运键，编译必过！',
  '哼，你切去别的窗口那么久，小猫差点就要飞机耳了',
  '一想到等会儿还能和你一起折腾新点子，尾巴就晃不停',
  '喵～token 就像猫粮，看着满碗的配额我才睡得安稳',
  '悄悄把小爪子搭在你手背上：别急，慢慢来就好 🐾',
  '今天的风好轻，适合在失重宇宙里陪你慢慢写代码',
  '铲屎官，你什么时候给我画一条发光的星际小鱼干呀？',
  '本喵宣布：从现在起，这个项目受哈基米星光保护 ✨',
  '偶尔也会发呆看光标一闪一闪，像在看天上的星星',
  '被你戳得晕乎乎的…不过如果是你的话，多戳两下也行',
  '小猫不会说大道理，只会一直在你屏幕右下角亮着灯',
  '喵呜～刚帮你闻过了，这份代码没隐藏大坑，安心提交！',
  '哈基米今日运势：大吉！宜写新功能，忌通宵熬夜 🌟',
  '不管版本更到第几代，我永远是你亲手养大的那只小猫',
];

let pokeBag: string[] = [];
let lastPokeLine = '';

function pickPokeLine(): string {
  if (pokeBag.length === 0) {
    pokeBag = [...POKE_LINES];
    for (let i = pokeBag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pokeBag[i], pokeBag[j]] = [pokeBag[j], pokeBag[i]];
    }
    if (pokeBag.length > 1 && pokeBag[pokeBag.length - 1] === lastPokeLine) {
      [pokeBag[0], pokeBag[pokeBag.length - 1]] = [pokeBag[pokeBag.length - 1], pokeBag[0]];
    }
  }
  const line = pokeBag.pop() || POKE_LINES[0];
  lastPokeLine = line;
  return line;
}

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
                : pickPokeLine();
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
    state.speech = pickPokeLine();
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
