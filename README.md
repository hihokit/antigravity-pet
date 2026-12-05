# Gemini 小宠物（Antigravity Pet）

<p align="center">
  <img src="./assets/Gemini.png" width="100" alt="图片描述" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/python-V3.10-blue" alt="Python V3.10" />
  &nbsp;&nbsp;
  <img src="https://img.shields.io/badge/node.js-V20-green" alt="Node.js V20" />
</p>




一个为 **Google Antigravity** 打造的 **侧边栏面板（MCP App）+ 桌面透明悬浮宠物** 一体化插件：在写代码与对话的同时，实时盯紧你的 **5 小时 / 周模型配额**、**单次会话 Token 消耗（`k` / `M` 自动换算）**、**上下文负载**与**缓存命中率**。

> **安全与合法合规声明**
> - **严格遵循官方插件规范**：完全基于 Antigravity 官方插件机制（MCP App、`hooks.json`、`rules/`、`skills/`）开发，**不修改、不注入、不篡改** Antigravity 客户端任何核心文件（如 `app.asar`）。
> - **不窃取、不持久化敏感凭证**：不扫描系统进程、不探测未公开端口、不绕过权限边界，**绝不落盘保存或泄露**任何账号密钥与临时认证 Token。
> - **100% 本地只读，零数据外发**：会话 Token 统计与配额快照全部在用户本机处理与存储，不向任何第三方服务器发送数据。
> - **透明托管、无后台残留**：由 Antigravity 统一托管生命周期，关闭软件或禁用插件后悬浮窗自动退出。

---

## 快速开始

只需 4 步，3 分钟即可在 Windows 上跑起来！

### 第 1 步：准备基础环境

1. **安装 Node.js（20 及以上）**
   - 前往 [nodejs.org](https://nodejs.org/) 下载 LTS 版本并一路默认安装。
   - 打开终端（PowerShell）验证：
     ```powershell
     node -v
     ```
2. **安装 Python（3.10 及以上）并安装 `PySide6`**（用于渲染透明悬浮桌面小宠物）
   - 若尚未安装 Python，可从 [python.org](https://www.python.org/) 或 Anaconda 安装（安装时勾选 *Add Python to PATH*）。
   - 在终端执行以下命令安装桌面悬浮窗依赖：
     ```powershell
     pip install PySide6
     ```
   - 验证是否安装成功（无报错即成功）：
     ```powershell
     python -c "import PySide6; print('OK')"
     ```

### 第 2 步：下载并构建插件

在终端中进入你喜欢的目录，执行：

```powershell
# 1. 克隆项目（或直接下载源码压缩包并解压）
git clone <你的仓库地址>
cd antigravity-pet

# 2. 安装构建依赖并打包
npm install
npm run build
```

看到类似 `Built dist/server.cjs (...), dist/app.html (...), and dist/floating_pet.py` 即表示构建成功。

### 第 3 步：一键安装到 Antigravity 插件目录

在 `antigravity-pet` 项目根目录下，直接复制运行下面这段 PowerShell 命令（会自动创建目标目录并复制所有必需文件）：

```powershell
$dst = "$env:USERPROFILE\.gemini\config\plugins\antigravity-pet"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item -Path "plugin.json","mcp_config.json","hooks.json","README.md" -Destination $dst -Force
Copy-Item -Path "assets","dist","rules","skills" -Destination $dst -Recurse -Force
```

> **多 Python / Anaconda 用户注意**：如果你电脑上同时装了多个 Python（比如系统 Python 和 Anaconda），且 `PySide6` 只装在其中一个环境里，请打开刚复制过去的 `$env:USERPROFILE\.gemini\config\plugins\antigravity-pet\mcp_config.json`，把 `ANTIGRAVITY_PET_PYTHON` 改成你安装 `PySide6` 的 `python.exe` 绝对路径（可通过在终端运行 `where.exe python` 查看），例如：
> ```json
> "env": {
>   "ANTIGRAVITY_PET_PYTHON": "C:\\Users\\你的用户名\\anaconda3\\python.exe"
> }
> ```
> 如果只有一个 Python 环境，直接留空或删除 `env` 字段即可，插件会自动检测。

### 第 4 步：在 Antigravity 中启用并召唤小宠物

1. **重启 Antigravity**（或在 Antigravity 的 **Plugins Manager（插件管理器）** 中刷新并确认 **Gemini 小宠物** 已启用）。
2. 在左侧/右侧边栏点击 **Gemini 小宠物** 图标打开面板（或在对话框里直接说：`打开 Gemini 小宠物`）。
3. 点击面板里的 **「✨ 召唤悬浮小宠物」**，透明桌宠就会飞到 Antigravity 窗口右下角！
4. 点击面板右上角的 **「⚡ 同步额度」**（或在对话中说 `刷新小宠物配额`），即可拉取最新的 `5h / week` 真实余额；之后在你正常让 Agent 执行终端命令时，插件还会静默自动保持配额最新。

---

## 核心功能

### 1. 实时模型配额监控（5 小时 & 周配额）
- **双周期完整展示**：在侧边栏按模型组（如 `Gemini Models`、`Claude and GPT models`）同时展示 **5 小时配额（`5h`）** 和 **周配额（`week`）** 的剩余百分比与重置倒计时。
- **最高精度单轮消耗统计**：在「上个会话那段时间的消耗额度」中分两行展示 `5h` 与 `week` 的精确百分比扣减（保留后端返回的最高有效小数精度）与耗时，并附带 `i` 悬停说明。
- **零打扰配额同步**：支持侧边栏右上角 **「⚡ 同步额度」** 手动一键同步（`skills/sync-quota`）以及终端命令静默并车刷新（`rules/AGENTS.md`，内置 60 秒冷却、零额外回合）。

### 2. 单次会话 Token 消耗与上下文健康度
- **自动 `k` / `M` 进位**：低于 1M 按 `k` 显示（如 `285.9k`），达到或超过 `1000k` 自动转为 `M` 进制（如 `18.42M`）。
- **明细拆分**：实时统计 **输入（Input）**、**缓存（Cache）**、**输出（Output）**、对话轮次、调用次数与 **缓存命中率（Cache Hit %）**。
- **当前上下文颜色分级**：`< 300k` 绿色 / `300k – 600k` 黄色 / `≥ 600k` 红色。
- **自定义主题会话下拉框**：默认 **「✨ 自动跟随最新对话」**，也可一键切换查看最近 6 条会话（自动同步官方标题与更新时间）。
- **全区块可折叠侧边栏**：桌面悬浮宠、萌宠互动、本次会话消耗、模型配额、状态预览 5 大模块均支持点击标题栏折叠/展开，并自动记忆状态。

### 3. 桌面透明悬浮小宠物（PySide6）
- **HiDPI 超清透明渲染**：按系统 DPI 缩放（125% / 150% 等）点对点渲染无边框透明角色与自定义宝石四角星，清晰无白边。
- **可折叠 Gemini 宝石四角星 HUD**：
  - 桌宠右下角常驻定制宝石四角星（`assets/star.png`），带低调的状态彩晕；
  - 点击四角星向左弹性展开淡紫水晶毛玻璃 + Gemini 四色彩虹边框胶囊，显示 `5h/week XX%/XX%`（带 90° 旋转与四色星尘爆发特效）；
  - 点击空白处、桌宠或静置 8 秒自动收起。
- **配套淡紫水晶对话气泡**：点击桌宠、本步消耗新增或整轮完成时，头顶弹出同款淡紫渐变毛玻璃 + 四色彩虹描边气泡与 `+k / +M` 增量浮字。
- **精准窗口吸附与前台联动**：
  - 使用 Windows DWM 接口去除隐形阴影边框，支持四边磁吸贴合与左侧自动水平镜像；
  - 默认「吸附窗口」模式下，Antigravity 在前台时置顶显示（窗口化/最大化/全屏均稳定），切到其他软件自动隐身，切回瞬间浮出；右键也可随时切换为「自由悬浮」。

### 4. 多套高分皮肤与随心情自动换装
内置 6 套透明高分皮肤（侧边栏保留原始立绘 `pet.webp`，悬浮宠使用独立皮肤包 `assets/skins/`），支持侧边栏或右键菜单双向同步切换：
- **`✨ 随心情自动切换`（默认）**：
  - 5h 配额 ≥ 60% → `🛸 小飞碟`（`ufo.png`）
  - 5h 配额 25%–59% → `☁️ 坐云朵`（`cloud2.png`）
  - 5h 配额 10%–24% → `🌙 发光弯月`（`moon.png`）
  - 5h 配额 < 10% → `💤 抱枕困`（`sleepy.png`）
- **手动可选皮肤**：`🛸 小飞碟`、`🌙 发光弯月`、`☁️ 趴云朵`、`☁️ 坐云朵`、`💤 抱枕困`、`☕ 等操作`。

---

## 常见问题（FAQ）

- **Q：点击「召唤悬浮小宠物」提示 `ModuleNotFoundError: No module named 'PySide6'`？**
  - 说明 Antigravity 启动时找到的默认 `python` 没装 `PySide6`。在终端执行 `where.exe python` 找到装有 `PySide6` 的那个 `python.exe` 路径，填进插件目录的 `mcp_config.json` → `env.ANTIGRAVITY_PET_PYTHON` 后重启 Antigravity 即可。
- **Q：刚安装好时配额区域是空的怎么办？**
  - 点侧边栏右上角的 **「⚡ 同步额度」**，或者在对话中直接输入 `刷新小宠物配额` 即可完成首次拉取。
- **Q：想让小宠物在桌面其他软件上也一直显示怎么办？**
  - 点击侧边栏的 **「🧲 吸附窗口」**（或右键小宠物 → 取消勾选「吸附 Antigravity 窗口」），即可切换为全局自由悬浮模式。

---

## 目录结构

```text
antigravity-pet/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP Server 启动配置
├── hooks.json                  # 生命周期钩子（SessionStart / PreInvocation / Stop）
├── rules/
│   └── AGENTS.md               # 终端命令静默并车刷新配额规则
├── skills/
│   └── sync-quota/SKILL.md     # 一键手动同步配额技能
├── assets/
│   ├── logo.png                # 插件图标
│   ├── pet.webp                # 侧边栏立绘
│   ├── star.png                # 悬浮宠底部宝石四角星
│   └── skins/                  # 悬浮宠 6 套高分透明皮肤
├── src/
│   ├── server/
│   │   ├── index.ts            # MCP Server、悬浮窗进程托管与状态同步
│   │   └── collector.ts        # 本地日志解析、配额与会话标题聚合
│   ├── hook/
│   │   └── sync.ts             # 配额快照同步、高精度差量计算与会话标题抓取
│   ├── ui/
│   │   ├── template.html       # 侧边栏 MCP App 页面与样式
│   │   └── app.ts              # 侧边栏前端交互逻辑
│   └── floating/
│       └── floating_pet.py     # PySide6 透明悬浮小宠物（Windows DWM 吸附 + 动效）
├── scripts/
│   └── build.mjs               # esbuild 打包脚本
└── dist/                       # 打包产物（server.cjs / hook_sync.cjs / app.html / floating_pet.py）
```
