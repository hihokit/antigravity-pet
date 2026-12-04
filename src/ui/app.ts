import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface QuotaBucket {
  remainingPercent: number;
  resetIn: string;
}

interface QuotaGroup {
  id: string;
  label: string;
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
}

interface SessionUsage {
  conversationId?: string;
  title?: string;
  runState?: string;
  totalK: number;
  inputK: number;
  cacheK: number;
  outputK: number;
  contextK?: number;
  cacheHitPercent?: number;
  turns: number;
  calls?: number;
  activeModel: string;
}

interface RecentSessionItem {
  id: string;
  title: string;
  updatedAgo: string;
}

interface LastTurnQuota {
  conversationId: string;
  groupLabel: string;
  fiveHourDeltaPct: number;
  weeklyDeltaPct: number;
  fiveHourDeltaPermille?: number;
  weeklyDeltaPermille?: number;
  durationSec: number;
  updatedAt: string;
}

interface PetState {
  isMock: boolean;
  dataStatus?: 'live' | 'partial' | 'mock';
  dataNote?: string;
  mood: 'happy' | 'chill' | 'hungry' | 'exhausted';
  speech: string;
  petsCount: number;
  floatingOpen: boolean;
  dockMode: boolean;
  skinMode?: string;
  floatingError: string;
  updatedAt: string;
  quotaGroups: QuotaGroup[];
  lastTurnQuota?: LastTurnQuota | null;
  primaryFiveHourPercent?: number;
  primaryFiveHourResetIn?: string;
  selectedSessionId?: string;
  recentSessions?: RecentSessionItem[];
  session: SessionUsage;
}

const MOOD_META: Record<PetState['mood'], { label: string; color: string; emoji: string }> = {
  happy: { label: '元气满满', color: '#8b5cf6', emoji: '✨' },
  chill: { label: '状态稳定', color: '#3b82f6', emoji: '💫' },
  hungry: { label: '有点饿了', color: '#f59e0b', emoji: '🍬' },
  exhausted: { label: '电量告急', color: '#ef4444', emoji: '💤' },
};

const app = new App({ name: 'antigravity-pet', version: '0.3.0' }, {});

let currentState: PetState = {
  isMock: true,
  dataStatus: 'mock',
  dataNote: '正在拉取实时数据…',
  mood: 'happy',
  speech: '正在连接 Antigravity 实时数据…',
  petsCount: 0,
  floatingOpen: false,
  dockMode: true,
  skinMode: 'auto',
  floatingError: '',
  updatedAt: new Date().toISOString(),
  quotaGroups: [],
  primaryFiveHourPercent: 100,
  primaryFiveHourResetIn: '—',
  session: {
    totalK: 0,
    inputK: 0,
    cacheK: 0,
    outputK: 0,
    turns: 0,
    calls: 0,
    activeModel: '—',
  },
};

function formatTokens(k: number): string {
  if (k >= 1000) {
    return `${(k / 1000).toFixed(2)}M`;
  }
  return `${k.toFixed(1)}k`;
}

function formatMaxPrecisionPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%';
  const trimmed = pct.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return `-${trimmed}%`;
}

function getBarColor(pct: number): string {
  if (pct >= 60) return 'linear-gradient(90deg, #8b5cf6, #ec4899)';
  if (pct >= 25) return 'linear-gradient(90deg, #3b82f6, #8b5cf6)';
  if (pct >= 10) return 'linear-gradient(90deg, #f59e0b, #fb923c)';
  return 'linear-gradient(90deg, #ef4444, #f97316)';
}

function spawnParticles(x: number, y: number, symbols: string[]) {
  const stage = document.getElementById('pet-stage');
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  for (let i = 0; i < 6; i++) {
    const el = document.createElement('span');
    el.className = 'particle';
    el.textContent = symbols[i % symbols.length];
    const angle = (Math.PI * 2 * i) / 6 + (Math.random() - 0.5) * 0.5;
    const dist = 36 + Math.random() * 28;
    el.style.left = `${x - rect.left}px`;
    el.style.top = `${y - rect.top}px`;
    el.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
    el.style.setProperty('--dy', `${Math.sin(angle) * dist - 18}px`);
    stage.appendChild(el);
    window.setTimeout(() => el.remove(), 750);
  }
}

function render(state: PetState) {
  currentState = state;
  const moodInfo = MOOD_META[state.mood] ?? MOOD_META.happy;

  const speechEl = document.getElementById('speech-text');
  if (speechEl) speechEl.textContent = state.speech;

  const moodBadge = document.getElementById('mood-badge');
  if (moodBadge) {
    moodBadge.textContent = `${moodInfo.emoji} ${moodInfo.label}`;
    moodBadge.style.borderColor = moodInfo.color;
  }

  const petWrapper = document.getElementById('pet-wrapper');
  if (petWrapper) {
    petWrapper.dataset.mood = state.mood;
  }

  // Floating pet controls
  const floatBtn = document.getElementById('float-toggle-btn');
  if (floatBtn) {
    floatBtn.textContent = state.floatingOpen ? '✖ 隐藏悬浮小宠物' : '✨ 召唤悬浮小宠物';
    floatBtn.classList.toggle('active', state.floatingOpen);
  }

  const dockBtn = document.getElementById('dock-toggle-btn');
  if (dockBtn) {
    dockBtn.textContent = state.dockMode ? '🧲 吸附窗口' : '☁ 自由悬浮';
  }

  const activeSkin = state.skinMode || 'auto';
  document.querySelectorAll<HTMLButtonElement>('[data-skin]').forEach((btn) => {
    btn.classList.toggle('skin-active', btn.dataset.skin === activeSkin);
  });

  const floatStatus = document.getElementById('float-status');
  if (floatStatus) {
    if (state.floatingError) {
      floatStatus.textContent = state.floatingError;
      floatStatus.classList.add('has-error');
    } else {
      floatStatus.textContent = '';
      floatStatus.classList.remove('has-error');
    }
  }

  const totalKEl = document.getElementById('session-total-k');
  if (totalKEl) totalKEl.textContent = formatTokens(state.session.totalK);

  const dropdownEl = document.getElementById('session-dropdown');
  const labelEl = document.getElementById('session-select-label');
  const menuEl = document.getElementById('session-select-menu');
  if (dropdownEl && labelEl && menuEl) {
    const desired = state.selectedSessionId || 'auto';
    const recent = state.recentSessions || [];
    const currentTitle = state.session.title || '当前会话';
    const sig = `${desired}|${currentTitle}|${recent.map((r) => `${r.id}:${r.title}:${r.updatedAgo}`).join(',')}`;
    if (dropdownEl.dataset.sig !== sig) {
      dropdownEl.dataset.sig = sig;
      menuEl.innerHTML = '';

      const options: Array<{ value: string; title: string; meta: string }> = [
        { value: 'auto', title: `✨ 自动跟随最新：${currentTitle}`, meta: '' },
        ...recent.map((item) => ({
          value: item.id,
          title: item.title,
          meta: item.updatedAgo,
        })),
      ];

      let activeLabel = options[0].title;
      for (const opt of options) {
        const isSelected = opt.value === desired;
        if (isSelected) {
          activeLabel = opt.meta ? `${opt.title}（${opt.meta}）` : opt.title;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `custom-select-option${isSelected ? ' selected' : ''}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');

        const titleSpan = document.createElement('span');
        titleSpan.className = 'custom-select-opt-title';
        titleSpan.textContent = opt.title;
        btn.appendChild(titleSpan);

        const metaSpan = document.createElement('span');
        metaSpan.className = 'custom-select-opt-meta';
        metaSpan.textContent = isSelected ? (opt.meta ? `${opt.meta} ✓` : '✓') : opt.meta;
        btn.appendChild(metaSpan);

        btn.addEventListener('click', () => {
          dropdownEl.classList.remove('open');
          const trigger = document.getElementById('session-select-trigger');
          if (trigger) trigger.setAttribute('aria-expanded', 'false');
          void triggerAction('select_session', { sessionId: opt.value });
        });
        menuEl.appendChild(btn);
      }
      labelEl.textContent = activeLabel;
    }
  }

  const turnsEl = document.getElementById('session-turns');
  if (turnsEl) {
    const callsText = state.session.calls ? ` · ${state.session.calls} 次调用` : '';
    turnsEl.textContent = `${state.session.turns} 轮${callsText}`;
  }

  const inEl = document.getElementById('tok-in');
  const cacheEl = document.getElementById('tok-cache');
  const outEl = document.getElementById('tok-out');
  if (inEl) inEl.textContent = formatTokens(state.session.inputK);
  if (cacheEl) cacheEl.textContent = formatTokens(state.session.cacheK ?? 0);
  if (outEl) outEl.textContent = formatTokens(state.session.outputK);

  const ctxK = state.session.contextK ?? 0;
  const cacheHit = state.session.cacheHitPercent ?? 0;
  const ctxEl = document.getElementById('ctx-size');
  if (ctxEl) {
    ctxEl.textContent = formatTokens(ctxK);
    ctxEl.style.color = ctxK >= 600 ? '#fb7185' : ctxK >= 300 ? '#fbbf24' : '#6ee7b7';
  }
  const hitEl = document.getElementById('cache-hit');
  if (hitEl) {
    hitEl.textContent = `${cacheHit}%`;
    hitEl.style.color = cacheHit >= 70 ? '#6ee7b7' : '';
  }

  const quotaList = document.getElementById('quota-list');
  if (quotaList) {
    quotaList.innerHTML = '';
    const groups = state.quotaGroups || [];
    if (groups.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'section-sub';
      empty.textContent = state.dataNote || '暂未获取到模型配额数据';
      quotaList.appendChild(empty);
    }
    for (const g of groups) {
      const box = document.createElement('div');
      box.className = 'quota-group';

      const header = document.createElement('div');
      header.className = 'quota-group-title';
      header.textContent = g.label;
      box.appendChild(header);

      const renderBucket = (tag: string, bucket: QuotaBucket | null) => {
        if (!bucket) return;
        const row = document.createElement('div');
        row.className = 'quota-row';
        row.innerHTML = `
          <div class="quota-head">
            <span class="quota-name"></span>
            <span class="quota-val"></span>
          </div>
          <div class="quota-track">
            <div class="quota-fill"></div>
          </div>
        `;
        const nameEl = row.querySelector('.quota-name') as HTMLElement;
        const valEl = row.querySelector('.quota-val') as HTMLElement;
        const fillEl = row.querySelector('.quota-fill') as HTMLElement;
        nameEl.textContent = tag;
        valEl.textContent = `${bucket.remainingPercent}% · ${bucket.resetIn}`;
        fillEl.style.width = `${Math.max(2, Math.min(100, bucket.remainingPercent))}%`;
        fillEl.style.background = getBarColor(bucket.remainingPercent);
        box.appendChild(row);
      };

      renderBucket('5h 配额', g.fiveHour);
      renderBucket('week 配额', g.weekly);
      quotaList.appendChild(box);
    }
  }

  const delta5hEl = document.getElementById('last-turn-5h');
  const deltaWeekEl = document.getElementById('last-turn-week');
  const durEl = document.getElementById('last-turn-duration');
  if (delta5hEl && deltaWeekEl) {
    const lt = state.lastTurnQuota;
    if (lt) {
      delta5hEl.textContent = formatMaxPrecisionPct(lt.fiveHourDeltaPct);
      deltaWeekEl.textContent = formatMaxPrecisionPct(lt.weeklyDeltaPct);
      if (durEl) durEl.textContent = `耗时 ${lt.durationSec}s`;
    } else {
      delta5hEl.textContent = '等待计算…';
      deltaWeekEl.textContent = '等待计算…';
      if (durEl) durEl.textContent = '';
    }
  }

  const petCountEl = document.getElementById('pet-count');
  if (petCountEl) {
    petCountEl.textContent = `已摸头 ${state.petsCount} 次`;
  }
}

let statusInFlight = false;

async function fetchStatus(force = false) {
  if (statusInFlight) return;
  statusInFlight = true;
  try {
    const res = await app.callServerTool({
      name: 'pet_get_status',
      arguments: { force },
    });
    if (res?.structuredContent) {
      render(res.structuredContent as unknown as PetState);
    }
  } catch (err) {
    console.error('pet_get_status failed:', err);
  } finally {
    statusInFlight = false;
  }
}

async function triggerAction(action: string, extra?: Record<string, unknown>) {
  try {
    const res = await app.callServerTool({
      name: 'pet_interact',
      arguments: { action, ...(extra || {}) },
    });
    if (res?.structuredContent) {
      render(res.structuredContent as unknown as PetState);
    }
  } catch (err) {
    console.error('pet_interact failed:', err);
  }
}

function wireEvents() {
  const petBtn = document.getElementById('pet-avatar');
  if (petBtn) {
    petBtn.addEventListener('click', (e) => {
      petBtn.classList.remove('boing');
      void petBtn.offsetWidth;
      petBtn.classList.add('boing');
      spawnParticles(e.clientX, e.clientY, ['✦', '💜', '✨', '⭐']);
      void triggerAction('poke');
    });
  }

  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      if (action) void triggerAction(action);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-skin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const skin = btn.dataset.skin;
      if (skin) void triggerAction('set_skin', { skin });
    });
  });

  const syncBtn = document.getElementById('sync-quota-btn');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      syncBtn.textContent = '⚡ 同步中…';
      try {
        await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: '刷新小宠物配额' }],
        });
      } catch (err) {
        console.error('sync-quota sendMessage failed:', err);
      } finally {
        window.setTimeout(() => {
          syncBtn.textContent = '⚡ 同步额度';
          void fetchStatus(true);
        }, 2500);
      }
    });
  }

  document.querySelectorAll<HTMLDetailsElement>('details.collapsible-card[data-section]').forEach((el) => {
    const key = `ag_pet_section_${el.dataset.section}`;
    try {
      const saved = window.localStorage.getItem(key);
      if (saved === '0') el.open = false;
      else if (saved === '1') el.open = true;
    } catch {
      // ignore storage restrictions
    }
    el.addEventListener('toggle', () => {
      try {
        window.localStorage.setItem(key, el.open ? '1' : '0');
      } catch {
        // ignore storage restrictions
      }
    });
  });

  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      void fetchStatus(true);
    });
  }

  const dropdownEl = document.getElementById('session-dropdown');
  const triggerEl = document.getElementById('session-select-trigger');
  if (dropdownEl && triggerEl) {
    triggerEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !dropdownEl.classList.contains('open');
      dropdownEl.classList.toggle('open', willOpen);
      triggerEl.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
    document.addEventListener('click', (e) => {
      if (!dropdownEl.contains(e.target as Node)) {
        dropdownEl.classList.remove('open');
        triggerEl.setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        dropdownEl.classList.remove('open');
        triggerEl.setAttribute('aria-expanded', 'false');
      }
    });
  }
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    render(result.structuredContent as unknown as PetState);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  wireEvents();
  render(currentState);

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    const syncBtn = document.getElementById('sync-quota-btn');
    if (syncBtn && caps?.message) {
      syncBtn.style.display = '';
    }

    // Pull live status immediately & every 6 seconds while panel is open
    void fetchStatus(false);
    window.setInterval(() => {
      void fetchStatus(false);
    }, 6000);
  } catch (err) {
    console.error('app.connect failed:', err);
  }
}

void init();
