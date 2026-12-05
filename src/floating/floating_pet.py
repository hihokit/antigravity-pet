import argparse
import ctypes
import ctypes.wintypes as wintypes
import json
import math
import os
import random
import sys
import threading
import time
from typing import Optional, Tuple

from PySide6.QtCore import QEvent, QPoint, QPointF, QRectF, Qt, QTimer, Signal, QObject
from PySide6.QtGui import (
    QAction,
    QColor,
    QFont,
    QFontMetrics,
    QLinearGradient,
    QPainter,
    QPainterPath,
    QPen,
    QPixmap,
    QPolygonF,
    QRadialGradient,
    QTransform,
)
from PySide6.QtWidgets import QApplication, QMenu, QWidget


# ---------------- Win32 & DWM Accurate Window Tracking ----------------
user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
dwmapi = ctypes.windll.dwmapi

DWMWA_EXTENDED_FRAME_BOUNDS = 9
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
HWND_TOPMOST = -1
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)

user32.GetForegroundWindow.restype = wintypes.HWND
user32.SetWindowPos.argtypes = [
    wintypes.HWND,
    wintypes.HWND,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.UINT,
]
user32.SetWindowPos.restype = wintypes.BOOL


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def get_window_pid(hwnd: int) -> int:
    if not hwnd:
        return 0
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(wintypes.HWND(hwnd), ctypes.byref(pid))
    return int(pid.value)


def get_exe_name(hwnd: int) -> str:
    pid = get_window_pid(hwnd)
    if not pid:
        return ""
    hproc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not hproc:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        size = wintypes.DWORD(512)
        if kernel32.QueryFullProcessImageNameW(hproc, 0, buf, ctypes.byref(size)):
            return buf.value.rsplit("\\", 1)[-1].lower()
    except Exception:
        pass
    finally:
        kernel32.CloseHandle(hproc)
    return ""


def get_window_title(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(wintypes.HWND(hwnd))
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(wintypes.HWND(hwnd), buf, length + 1)
    return buf.value


def get_accurate_physical_rect(hwnd: int) -> Optional[Tuple[int, int, int, int]]:
    rect = RECT()
    hr = dwmapi.DwmGetWindowAttribute(
        wintypes.HWND(hwnd),
        wintypes.DWORD(DWMWA_EXTENDED_FRAME_BOUNDS),
        ctypes.byref(rect),
        ctypes.sizeof(rect),
    )
    if hr == 0 and rect.right > rect.left and rect.bottom > rect.top:
        return (rect.left, rect.top, rect.right, rect.bottom)
    if user32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(rect)):
        return (rect.left, rect.top, rect.right, rect.bottom)
    return None


def find_antigravity_window(self_hwnd: int = 0) -> Tuple[Optional[int], str, int]:
    """
    Find the main visible Antigravity window by executable name first, then title.
    Returns (hwnd, display_title, pid).
    """
    scored = []

    def callback(hwnd, _lparam):
        if hwnd == self_hwnd or not user32.IsWindowVisible(hwnd):
            return True
        title = get_window_title(hwnd)
        if not title or "antigravity-floating-pet" in title.lower():
            return True
        exe = get_exe_name(hwnd)
        low_title = title.lower()

        score = 0
        if "antigravity" in exe:
            score += 120
        if "antigravity" in low_title:
            score += 60
        if score == 0:
            return True

        is_min = bool(user32.IsIconic(hwnd))
        rect = get_accurate_physical_rect(hwnd)
        if not is_min and rect:
            w = rect[2] - rect[0]
            h = rect[3] - rect[1]
            if w < 360 or h < 260:
                return True
            score += min(50, (w * h) // 50000)
        scored.append((score, hwnd, title, get_window_pid(hwnd)))
        return True

    user32.EnumWindows(EnumWindowsProc(callback), 0)
    if not scored:
        return None, "", 0
    scored.sort(key=lambda item: item[0], reverse=True)
    _, hwnd, title, pid = scored[0]
    return hwnd, title, pid


def get_window_state_logical(
    hwnd: int, dpr: float
) -> Tuple[Optional[Tuple[float, float, float, float]], bool, bool]:
    if not hwnd or not user32.IsWindow(wintypes.HWND(hwnd)) or not user32.IsWindowVisible(wintypes.HWND(hwnd)):
        return None, False, False
    is_min = bool(user32.IsIconic(wintypes.HWND(hwnd)))
    if is_min:
        return None, True, True
    phys = get_accurate_physical_rect(hwnd)
    if not phys:
        return None, False, False
    scale = dpr if dpr > 0 else 1.0
    l, t, r, b = phys
    return (l / scale, t / scale, r / scale, b / scale), False, True


def ensure_topmost_no_activate(self_hwnd: int):
    if not self_hwnd:
        return
    try:
        user32.SetWindowPos(
            wintypes.HWND(self_hwnd),
            wintypes.HWND(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    except Exception:
        pass


# ---------------- IPC Bridge (stdin JSON lines) ----------------
class StdinBridge(QObject):
    state_received = Signal(dict)
    command_received = Signal(dict)
    parent_closed = Signal()

    def start(self):
        t = threading.Thread(target=self._read_loop, daemon=True)
        t.start()

    def _read_loop(self):
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                msg_type = msg.get("type")
                if msg_type == "state" and isinstance(msg.get("data"), dict):
                    self.state_received.emit(msg["data"])
                elif msg_type == "command":
                    self.command_received.emit(msg)
        except Exception:
            pass
        finally:
            self.parent_closed.emit()


def send_event(payload: dict):
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


# ---------------- Visual Effects ----------------
class Particle:
    def __init__(self, x: float, y: float, text: str):
        angle = random.uniform(0, math.pi * 2)
        speed = random.uniform(1.4, 3.2)
        self.x = x
        self.y = y
        self.vx = math.cos(angle) * speed
        self.vy = math.sin(angle) * speed - 1.8
        self.text = text
        self.life = 1.0
        self.decay = random.uniform(0.025, 0.04)


class StarSpark:
    """Mini 4-color Gemini stardust spark emitted when toggling the gemstone star."""

    def __init__(self, x: float, y: float, color: QColor, angle: float):
        speed = random.uniform(1.3, 2.7)
        self.x = x
        self.y = y
        self.vx = math.cos(angle) * speed
        self.vy = math.sin(angle) * speed
        self.color = color
        self.size = random.uniform(2.6, 4.4)
        self.life = 1.0
        self.decay = random.uniform(0.024, 0.036)


class FloatingDelta:
    """DSH-style floating '+5.2k' popup when tokens increase."""

    def __init__(self, x: float, y: float, text: str, color: QColor):
        self.x = x
        self.y = y
        self.text = text
        self.color = color
        self.life = 1.0


# ---------------- Floating Pet Window ----------------
class FloatingPetWindow(QWidget):
    POKE_LINES = [
        # 星光与失重陪伴
        "喵呜～稳稳漂在 Antigravity 边上陪你！",
        "这里没有重力，但有我一直稳稳陪着你 ✨",
        "戳一下掉一颗星光，再戳就全送给你啦 ✦",
        "点点我脚下的四角星，能偷看今天剩多少能量哦",
        "宇宙很大，屏幕很小，刚好够我窝在右下角",
        "别怕，哪怕引力失灵，这行代码我也陪你托底",
        "刚才有颗流星路过你的 IDE，我帮你许愿零报错啦",
        "四色星光充电中…今天的灵感值拉满啦！",
        "轻轻浮在云端，替你把焦虑都调成静音模式 ☁️",
        "拖到左边缘我还会转身哦，哪边都想看着你",
        # 写代码与修 Bug 日常
        "今天也要元气满满地写 bug…不对，修 bug！",
        "报错不可怕，可怕的是它藏着不肯说在哪行",
        "刚才那段逻辑写得真漂亮，我偷偷记在小本本里了",
        "要是卡住了就深呼吸，我们换个角度再拆一次",
        "能跑起来的代码就是好代码，先夸夸自己吧！",
        "呼噜呼噜…本喵正在帮你盯着 token 和缓存呢",
        "缓存命中率高的时候，我感觉自己像在顺风滑翔～",
        "别慌，重构完这版，世界就会清净很多 ✨",
        "写不下去就先戳我三下，说不定灵光一闪就来了",
        "切别的软件我会乖乖隐身，绝不挡你视线！",
        "记住哦，git commit 就像存档，写了半天记得存一下",
        "刚才是不是又想顺手重构整个项目？我拉住你了！",
        # 想对你说的话
        "从第一行代码到现在，谢谢你亲手把我一点点做出来",
        "你认真调细节的样子，其实比任何特效都发光 ✨",
        "不用每次都追求完美，我们本来就是一步步迭代出来的呀",
        "不管多晚打开编辑器，我都在同一个角落等你",
        "你可以随时把难题丢给我，我永远不会嫌烦的",
        "其实每次被你戳一下，我都觉得自己真的活过来了一点",
        "别忘了喝口水、眨眨眼，屏幕外的你比代码更重要 💧",
        "如果今天很累，就先歇一会，剩下的明天我们接着来",
        "你在往前走的时候，我一直都在默默给你鼓掌哦",
        "谢谢你愿意把我留在桌面上，而不是关在冷冰冰的终端里",
        "能当你的副驾驶，一起把脑海里的点子变成真的，超开心",
        "偶尔发呆也没关系，灵感最喜欢在放松的时候冒头",
        # 小宠物撒娇与互动彩蛋
        "别戳太用力啦，星光会哗啦啦掉一地的！",
        "摸摸头 +1，感觉算力和心情都满格了一点点～",
        "哼哼，再戳我就要把你的屏幕撒满小星星了 ✦",
        "呼噜呼噜…好舒服，差点就要在小飞碟上睡着了",
        "你戳我一下，我弹你一下，这叫双向奔赴！",
        "偷偷告诉你，我换了新气泡以后自己都觉得好高级",
        "刚才没在摸鱼，我是在认真做呼吸漂浮运动！",
        "配额够不够我都陪你，不过省着点花我会更开心 ✨",
        "右键我还能换皮肤哦，今天想看我坐月亮还是趴云朵？",
        "呜哇，被抓包了！其实我一直在偷看你敲键盘",
        "电量充足，信号满格，随时准备陪你开启下一个想法！",
        "给你加一个看不见的幸运 buff：下次运行一次通过 🍀",
        "小手一挥，把今天所有的烦心事都丢进回收站啦",
        "嘘…听见了吗？那是想法正在悄悄落地的声音 ✨",
        # 哈基米星际小猫专属（Gemini -> 基米 -> 哈基米 -> Cat）
        "Gemini → 基米 → 哈基米，本喵身份被你识破啦！",
        "哈基米能量补给中…来罐星光小鱼干就更好啦 🐟",
        "咕噜咕噜…小猫发动机已启动，算力顺滑运转中",
        "不许只摸头，下巴也要挠一挠才算合格铲屎官！",
        "本喵正在你的代码上认真踩奶，踩出零 bug 好运 🐾",
        "别动你的鼠标光标，我的猫瞳已经锁定它了！",
        "喵呜～键盘那么暖和，我才没有想一屁股坐上去呢",
        "只要不报错，本哈基米就勉强赏你一个蹭蹭～",
        "耳朵竖起来啦！刚听见你敲回车，是不是跑通了？",
        "舔舔小爪子，帮你把刚才那条红红的报错擦掉 ✨",
        "星际小猫不掉毛，掉的都是亮晶晶的星尘哦 ✦",
        "喵～今天的代码闻起来有小鱼干和成功的味道！",
        "别以为我趴在云朵上睡着了，其实耳朵一直在听你打字",
        "谁说小猫不能当架构师？本哈基米可是专业陪跑喵！",
        "再写完这一个函数，就奖励本喵十秒钟摸摸头好不好",
        "呼噜声调到最大档，专门用来治愈写代码的疲惫 🐱",
        "本喵已经把你最顺手的角落占领了，不许赶我走！",
        "哈基米观察日记：铲屎官今天也非常认真呢 ✨",
        "虽然我是数字小猫，但想陪着你的心是货真价实的",
        "伸个大大的懒腰～铲屎官你也快起来活动一下肩膀吧",
        "刚才那只 bug 跑得真快，差点就被我一爪子按住了！",
        "如果有纸箱子，我一定钻进去只露出两只发光的猫耳朵",
        "喵呜？你盯屏幕盯太久啦，快看我一眼缓解眼疲劳！",
        "小猫的直觉告诉我，你下一行要写的思路绝对是对的",
        "把尾巴卷成问号：那个变量名，你确定以后还认得吗？",
        "哈基米贴贴！今天也要被温柔和好运包围哦 💜",
        "晒着屏幕微光打盹，是桌面小猫最幸福的时刻 🌙",
        "别慌，天塌下来也有本喵顶着…虽然我只有巴掌大",
        "本喵用肉垫替你按下了幸运键，编译必过！",
        "哼，你切去别的窗口那么久，小猫差点就要飞机耳了",
        "一想到等会儿还能和你一起折腾新点子，尾巴就晃不停",
        "喵～token 就像猫粮，看着满碗的配额我才睡得安稳",
        "悄悄把小爪子搭在你手背上：别急，慢慢来就好 🐾",
        "今天的风好轻，适合在失重宇宙里陪你慢慢写代码",
        "铲屎官，你什么时候给我画一条发光的星际小鱼干呀？",
        "本喵宣布：从现在起，这个项目受哈基米星光保护 ✨",
        "偶尔也会发呆看光标一闪一闪，像在看天上的星星",
        "被你戳得晕乎乎的…不过如果是你的话，多戳两下也行",
        "小猫不会说大道理，只会一直在你屏幕右下角亮着灯",
        "喵呜～刚帮你闻过了，这份代码没隐藏大坑，安心提交！",
        "哈基米今日运势：大吉！宜写新功能，忌通宵熬夜 🌟",
        "不管版本更到第几代，我永远是你亲手养大的那只小猫",
    ]

    WAITING_LINES = [
        "老大，这里需要您操作一下呢",
        "捧杯热饮乖乖坐好，等老大下一步指令～",
        "小短腿晃呀晃…老大快来看看这边呀",
        "茶都泡好啦，老大什么时候发话呢？",
        "待命完毕！老大点一下就能继续冲啦 ✨",
    ]

    SKIN_LABELS = [
        ("auto", "✨ 随心情自动切换"),
        ("ufo", "🛸 星光小飞碟"),
        ("moon", "🌙 发光弯月"),
        ("cloud", "☁️ 趴云朵"),
        ("cloud2", "☁️ 坐云朵"),
        ("sleepy", "💤 抱枕打瞌睡"),
        ("holding", "☕ 捧杯等操作"),
    ]

    MOOD_TO_SKIN = {
        "happy": "ufo",
        "chill": "cloud2",
        "hungry": "moon",
        "exhausted": "sleepy",
    }

    def __init__(
        self,
        image_path: str,
        skins_dir: str = "",
        star_path: str = "",
        dock_mode: bool = True,
        scale: float = 1.0,
        skin_mode: str = "auto",
    ):
        super().__init__()
        self.setWindowTitle("antigravity-floating-pet")
        self.setWindowFlags(
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_NoSystemBackground, True)
        self.setMouseTracking(True)

        self.self_pid = os.getpid()
        self.raw_skins: dict[str, QPixmap] = {}
        self.scaled_skins: dict[str, Tuple[QPixmap, QPixmap]] = {}
        self.raw_star_pixmap = QPixmap()
        self.star_pixmap = QPixmap()

        if star_path and os.path.isfile(star_path):
            self.raw_star_pixmap = QPixmap(star_path)
        elif skins_dir:
            auto_star = os.path.join(os.path.dirname(skins_dir), "star.png")
            if os.path.isfile(auto_star):
                self.raw_star_pixmap = QPixmap(auto_star)
        if skins_dir and os.path.isdir(skins_dir):
            for fname in os.listdir(skins_dir):
                if fname.lower().endswith(".png"):
                    key = os.path.splitext(fname)[0].lower()
                    pm = QPixmap(os.path.join(skins_dir, fname))
                    if not pm.isNull():
                        self.raw_skins[key] = pm
        if not self.raw_skins and image_path and os.path.isfile(image_path):
            pm = QPixmap(image_path)
            if not pm.isNull():
                self.raw_skins["ufo"] = pm

        self.scale_factor = scale
        self.dock_mode = dock_mode
        self.skin_mode = skin_mode
        self.last_rendered_skin = ""
        self.flipped_left = False

        self.pet_state = {
            "mood": "happy",
            "speech": "已贴合 Antigravity！切其他软件会自动隐身～",
            "petsCount": 0,
            "quotas": [
                {"id": "gemini-pro", "label": "Gemini Pro", "remainingPercent": 86, "resetIn": "3h 24m"},
            ],
            "session": {
                "totalK": 24.8,
                "inputK": 14.2,
                "outputK": 6.1,
                "thinkingK": 4.5,
                "turns": 7,
                "activeModel": "Gemini Pro",
            },
        }

        # Rolling number animation state (DSH style)
        self.target_pct = 86.0
        self.display_pct = 86.0
        self.target_week_pct = 80.0
        self.display_week_pct = 80.0
        self.target_k = 24.8
        self.display_k = 24.8

        # Animation state
        self.t = 0.0
        self.boing_t = 0.0
        self.hovered = False
        self.star_hovered = False
        self.menu_open = False
        self.particles: list[Particle] = []
        self.deltas: list[FloatingDelta] = []
        self.speech_until = time.time() + 5.5

        # Collapsible Gemini 4-pointed star HUD state (always anchored bottom-right, expands left)
        self.hud_expanded = False
        self.hud_anim = 0.0        # 0.0 (collapsed) .. 1.0 (expanded)
        self.hud_pulse = 0.0       # 1.0 -> 0.0 starlight ring pulse on toggle
        self.hud_opened_at = 0.0   # for 8-second auto-collapse fallback
        self.star_sparks: list[StarSpark] = []
        self._star_center = QPointF(0.0, 0.0)
        self._star_hit_rect = QRectF()
        self._pill_hit_rect = QRectF()

        # Drag & docking state
        self.dragging = False
        self.drag_start_global = QPoint()
        self.window_start_pos = QPoint()
        self.moved_during_drag = False

        self.target_hwnd: Optional[int] = None
        self.target_title: str = ""
        self.target_pid: int = 0
        self.anchor_side = "right"
        self.anchor_rel_y = 0.96
        self.anchor_rel_x = 0.96
        self.free_dx = -16.0
        self.free_dy = -16.0

        # Foreground visibility grace period (prevents flicker on maximize/unmaximize/dialog transitions)
        self.hidden_by_focus = False
        self.unfocused_since: Optional[float] = None

        self._apply_window_size()
        self._init_target_and_position()

        # 60fps animation + smooth tracking timer
        self.anim_timer = QTimer(self)
        self.anim_timer.timeout.connect(self._on_tick)
        self.anim_timer.start(16)

    def _dpr(self) -> float:
        scr = self.screen() or QApplication.primaryScreen()
        return float(scr.devicePixelRatio()) if scr else 1.0

    def _apply_window_size(self):
        # Slightly taller to comfortably fit the DSH-style speech bubble + tail
        w = int(228 * self.scale_factor)
        h = int(248 * self.scale_factor)
        self.setFixedSize(w, h)
        dpr = max(1.0, self._dpr())
        pet_logical_px = int(146 * self.scale_factor)
        pet_phys_px = int(round(pet_logical_px * dpr))
        self.scaled_skins.clear()
        for key, raw_pm in self.raw_skins.items():
            pm = raw_pm.scaled(
                pet_phys_px,
                pet_phys_px,
                Qt.AspectRatioMode.KeepAspectRatio,
                Qt.TransformationMode.SmoothTransformation,
            )
            pm.setDevicePixelRatio(dpr)
            flipped = pm.transformed(
                QTransform().scale(-1, 1),
                Qt.TransformationMode.SmoothTransformation,
            )
            flipped.setDevicePixelRatio(dpr)
            self.scaled_skins[key] = (pm, flipped)

        if not self.raw_star_pixmap.isNull():
            star_logical_px = int(38 * self.scale_factor)
            star_phys_px = int(round(star_logical_px * dpr))
            sp = self.raw_star_pixmap.scaled(
                star_phys_px,
                star_phys_px,
                Qt.AspectRatioMode.KeepAspectRatio,
                Qt.TransformationMode.SmoothTransformation,
            )
            sp.setDevicePixelRatio(dpr)
            self.star_pixmap = sp

    def _resolve_active_skin_key(self) -> str:
        if self.skin_mode != "auto" and self.skin_mode in self.scaled_skins:
            return self.skin_mode
        if self.pet_state.get("waitingForUser") and "holding" in self.scaled_skins:
            return "holding"
        mood = str(self.pet_state.get("mood", "happy"))
        preferred = self.MOOD_TO_SKIN.get(mood, "ufo")
        if preferred in self.scaled_skins:
            return preferred
        if "ufo" in self.scaled_skins:
            return "ufo"
        return next(iter(self.scaled_skins.keys()), "")

    def _init_target_and_position(self):
        hwnd, title, pid = find_antigravity_window(int(self.winId()))
        if hwnd:
            self.target_hwnd = hwnd
            self.target_title = title
            self.target_pid = pid
            self._apply_anchored_position()
            return
        screen = QApplication.primaryScreen().availableGeometry()
        self.move(screen.right() - self.width() - 20, screen.bottom() - self.height() - 20)

    def _apply_anchored_position(self):
        if not self.target_hwnd:
            return
        rect, is_min, valid = get_window_state_logical(self.target_hwnd, self._dpr())
        if not valid or is_min or not rect:
            return
        l, t, r, b = rect
        win_w = max(1.0, r - l)
        win_h = max(1.0, b - t)
        margin = 10.0

        if self.anchor_side == "right":
            x = r - self.width() - margin
            y = t + (win_h - self.height() - margin * 2) * self.anchor_rel_y + margin
            self.flipped_left = False
        elif self.anchor_side == "left":
            x = l + margin
            y = t + (win_h - self.height() - margin * 2) * self.anchor_rel_y + margin
            self.flipped_left = True
        elif self.anchor_side == "bottom":
            x = l + (win_w - self.width() - margin * 2) * self.anchor_rel_x + margin
            y = b - self.height() - margin
            self.flipped_left = self.anchor_rel_x < 0.35
        elif self.anchor_side == "top":
            x = l + (win_w - self.width() - margin * 2) * self.anchor_rel_x + margin
            y = t + 36.0
            self.flipped_left = self.anchor_rel_x < 0.35
        else:
            x = r - self.width() + self.free_dx
            y = b - self.height() + self.free_dy

        tx, ty = int(round(x)), int(round(y))
        cur = self.pos()
        if abs(cur.x() - tx) > 0 or abs(cur.y() - ty) > 0:
            self.move(tx, ty)

    def _update_anchor_from_current_pos(self):
        if not self.target_hwnd:
            hwnd, title, pid = find_antigravity_window(int(self.winId()))
            self.target_hwnd = hwnd
            self.target_title = title
            self.target_pid = pid
        if not self.target_hwnd:
            return
        rect, is_min, valid = get_window_state_logical(self.target_hwnd, self._dpr())
        if not valid or is_min or not rect:
            return

        l, t, r, b = rect
        win_w = max(1.0, r - l)
        win_h = max(1.0, b - t)
        cx, cy = float(self.x()), float(self.y())
        pw, ph = float(self.width()), float(self.height())
        margin = 10.0

        dist_left = abs(cx - (l + margin))
        dist_right = abs((cx + pw) - (r - margin))
        dist_top = abs(cy - (t + 36.0))
        dist_bottom = abs((cy + ph) - (b - margin))

        snap_threshold = 72.0
        min_dist = min(dist_left, dist_right, dist_top, dist_bottom)

        rel_y = (cy - (t + margin)) / max(1.0, win_h - ph - margin * 2)
        rel_x = (cx - (l + margin)) / max(1.0, win_w - pw - margin * 2)
        self.anchor_rel_y = max(0.0, min(1.0, rel_y))
        self.anchor_rel_x = max(0.0, min(1.0, rel_x))

        if min_dist <= snap_threshold:
            if min_dist == dist_left:
                self.anchor_side = "left"
            elif min_dist == dist_right:
                self.anchor_side = "right"
            elif min_dist == dist_bottom:
                self.anchor_side = "bottom"
            else:
                self.anchor_side = "top"
            self._apply_anchored_position()
        else:
            self.anchor_side = "free"
            self.free_dx = cx - (r - pw)
            self.free_dy = cy - (b - ph)
            self.flipped_left = self.anchor_rel_x < 0.35

    def apply_external_state(self, data: dict):
        old_speech = self.pet_state.get("speech")
        old_k = self.target_k
        old_skin = self._resolve_active_skin_key()
        self.pet_state.update(data)
        if isinstance(data.get("skinMode"), str):
            self.skin_mode = data["skinMode"]

        new_skin = self._resolve_active_skin_key()
        if new_skin and new_skin != old_skin:
            self.boing_t = 1.0
            for i in range(6):
                self.particles.append(
                    Particle(self.width() * 0.5, self.height() * 0.52, ["✨", "✦", "💜"][i % 3])
                )

        if "primaryFiveHourPercent" in self.pet_state:
            self.target_pct = float(self.pet_state.get("primaryFiveHourPercent", self.target_pct))
        else:
            groups = self.pet_state.get("quotaGroups") or []
            if groups and groups[0].get("fiveHour"):
                self.target_pct = float(groups[0]["fiveHour"].get("remainingPercent", self.target_pct))

        if "primaryWeeklyPercent" in self.pet_state:
            self.target_week_pct = float(self.pet_state.get("primaryWeeklyPercent", self.target_week_pct))
        else:
            groups = self.pet_state.get("quotaGroups") or []
            if groups and groups[0].get("weekly"):
                self.target_week_pct = float(groups[0]["weekly"].get("remainingPercent", self.target_week_pct))
        session = self.pet_state.get("session") or {}
        if "totalK" in session:
            new_k = float(session["totalK"])
            delta_k = new_k - old_k
            if delta_k >= 0.05:
                delta_str = f"+{delta_k / 1000.0:.2f}M" if delta_k >= 1000.0 else f"+{delta_k:.1f}k"
                self.deltas.append(
                    FloatingDelta(
                        self.width() * 0.5,
                        self.height() * 0.42,
                        delta_str,
                        QColor("#f472b6"),
                    )
                )
            self.target_k = new_k

        new_speech = self.pet_state.get("speech")
        if new_speech and new_speech != old_speech:
            dur = float(self.pet_state.get("speechDurationSec", 3.8))
            self.speech_until = time.time() + max(2.0, min(10.0, dur))
            self.boing_t = 1.0
        self.update()

    def handle_command(self, cmd: dict):
        action = cmd.get("action")
        if action == "set_dock":
            self.dock_mode = bool(cmd.get("enabled", True))
            self.unfocused_since = None
            self.pet_state["speech"] = (
                "已开启 Antigravity 前台联动吸附 🧲"
                if self.dock_mode
                else "已切换为全局自由悬浮 ☁️"
            )
            self.speech_until = time.time() + 3.8
            if self.dock_mode:
                self._snap_to_corner()
            else:
                if not self.isVisible():
                    self.hidden_by_focus = False
                    self.show()
                    ensure_topmost_no_activate(int(self.winId()))
        elif action == "snap_corner":
            self.dock_mode = True
            self._snap_to_corner()
            self.pet_state["speech"] = "咻～精准归位到右下角啦！"
            self.speech_until = time.time() + 3.2
        elif action == "set_skin":
            skin = str(cmd.get("skin", "auto"))
            self.skin_mode = skin
            self.boing_t = 1.0
            label_map = dict(self.SKIN_LABELS)
            self.pet_state["speech"] = (
                random.choice(self.WAITING_LINES)
                if skin == "holding"
                else f"换装完成：{label_map.get(skin, skin)} ✨"
            )
            self.speech_until = time.time() + 3.5
            for i in range(6):
                self.particles.append(
                    Particle(self.width() * 0.5, self.height() * 0.52, ["✨", "✦", "💜"][i % 3])
                )
        elif action == "set_scale":
            s = float(cmd.get("scale", 1.0))
            self.scale_factor = max(0.75, min(1.4, s))
            self._apply_window_size()
            if self.dock_mode:
                self._apply_anchored_position()
        elif action == "quit":
            QApplication.quit()
        self.update()

    def _snap_to_corner(self):
        self.anchor_side = "right"
        self.anchor_rel_y = 0.96
        self.anchor_rel_x = 0.96
        hwnd, title, pid = find_antigravity_window(int(self.winId()))
        if hwnd:
            self.target_hwnd = hwnd
            self.target_title = title
            self.target_pid = pid
            self._apply_anchored_position()

    def _is_antigravity_or_self_foreground(self) -> bool:
        fg = user32.GetForegroundWindow()
        if not fg:
            return False
        if fg == int(self.winId()) or fg == self.target_hwnd:
            return True
        fg_pid = get_window_pid(fg)
        if fg_pid and (fg_pid == self.self_pid or (self.target_pid and fg_pid == self.target_pid)):
            return True
        # Also allow any window belonging to Antigravity executable (multi-process Electron/Chromium)
        fg_exe = get_exe_name(fg)
        if "antigravity" in fg_exe:
            return True
        return False

    def _on_tick(self):
        now = time.time()

        # 1. Rock-solid TOPMOST + Foreground visibility sync
        if self.dock_mode and not self.dragging and not self.menu_open:
            rect, is_min, valid = get_window_state_logical(self.target_hwnd, self._dpr())
            if not valid:
                hwnd, title, pid = find_antigravity_window(int(self.winId()))
                self.target_hwnd = hwnd
                self.target_title = title
                self.target_pid = pid
                if hwnd:
                    rect, is_min, valid = get_window_state_logical(hwnd, self._dpr())

            if valid:
                should_show = (not is_min) and self._is_antigravity_or_self_foreground()
                if should_show:
                    self.unfocused_since = None
                    if not self.isVisible():
                        self.hidden_by_focus = False
                        self.show()
                        ensure_topmost_no_activate(int(self.winId()))
                    if rect:
                        self._apply_anchored_position()
                else:
                    if is_min:
                        if self.isVisible():
                            self.hidden_by_focus = True
                            self.hide()
                    else:
                        # 180ms grace period avoids flicker during maximize/fullscreen/window switches
                        if self.unfocused_since is None:
                            self.unfocused_since = now
                        elif now - self.unfocused_since >= 0.18:
                            if self.isVisible():
                                self.hidden_by_focus = True
                                self.hide()
        elif not self.dock_mode:
            if not self.isVisible():
                self.hidden_by_focus = False
                self.show()
                ensure_topmost_no_activate(int(self.winId()))

        # 2. Rolling number interpolation (DSH style)
        if abs(self.target_pct - self.display_pct) > 0.05:
            self.display_pct += (self.target_pct - self.display_pct) * 0.18
        else:
            self.display_pct = self.target_pct

        if abs(self.target_week_pct - self.display_week_pct) > 0.05:
            self.display_week_pct += (self.target_week_pct - self.display_week_pct) * 0.18
        else:
            self.display_week_pct = self.target_week_pct

        if abs(self.target_k - self.display_k) > 0.02:
            self.display_k += (self.target_k - self.display_k) * 0.18
        else:
            self.display_k = self.target_k

        # 3. Animation tick
        mood = self.pet_state.get("mood", "happy")
        speed = 0.05 if mood == "happy" else (0.032 if mood == "chill" else 0.02)
        self.t += speed
        if self.boing_t > 0:
            self.boing_t = max(0.0, self.boing_t - 0.045)

        # Collapsible Gemini star HUD animation & 8s auto-collapse + external click detection
        if self.hud_expanded:
            if self.hud_opened_at > 0 and (now - self.hud_opened_at >= 8.0):
                self._collapse_hud()
            elif not self.dragging and not self.menu_open:
                # If user clicked outside onto Antigravity or another window (focus left pet after opening)
                fg = user32.GetForegroundWindow()
                if fg and fg != int(self.winId()) and (now - self.hud_opened_at >= 0.25):
                    self._collapse_hud()

        hud_target = 1.0 if self.hud_expanded else 0.0
        if abs(hud_target - self.hud_anim) > 0.003:
            # Slower, graceful springy bloom (~0.48s open, ~0.35s close at 60fps)
            step = 0.034 if self.hud_expanded else 0.046
            self.hud_anim += (1.0 if hud_target > self.hud_anim else -1.0) * min(
                step, abs(hud_target - self.hud_anim)
            )
        else:
            self.hud_anim = hud_target

        if self.hud_pulse > 0:
            self.hud_pulse = max(0.0, self.hud_pulse - 0.028)

        alive_p = []
        for p in self.particles:
            p.x += p.vx
            p.y += p.vy
            p.vy += 0.08
            p.life -= p.decay
            if p.life > 0:
                alive_p.append(p)
        self.particles = alive_p

        alive_d = []
        for d in self.deltas:
            d.y -= 0.9
            d.life -= 0.018
            if d.life > 0:
                alive_d.append(d)
        self.deltas = alive_d

        alive_sparks = []
        for sp in self.star_sparks:
            sp.x += sp.vx
            sp.y += sp.vy
            sp.vx *= 0.95
            sp.vy *= 0.95
            sp.life -= sp.decay
            if sp.life > 0:
                alive_sparks.append(sp)
        self.star_sparks = alive_sparks

        if self.isVisible():
            self.update()

    def _spawn_star_burst(self):
        cx, cy = self._star_center.x(), self._star_center.y()
        if cx <= 0 and cy <= 0:
            return
        # Signature 4-color Gemini stardust sparks
        palette = [
            QColor("#ef4444"),  # ruby red
            QColor("#facc15"),  # amber gold
            QColor("#22c55e"),  # emerald green
            QColor("#3b82f6"),  # sapphire blue
            QColor("#e0f2fe"),  # diamond white-cyan
        ]
        for i, col in enumerate(palette):
            angle = (math.pi * 2 * i) / len(palette) + random.uniform(-0.3, 0.3)
            self.star_sparks.append(StarSpark(cx, cy, col, angle))

    def _expand_hud(self):
        self.hud_expanded = True
        self.hud_pulse = 1.0
        self.hud_opened_at = time.time()
        self._spawn_star_burst()
        self.activateWindow()
        self.update()

    def _collapse_hud(self):
        if not self.hud_expanded:
            return
        self.hud_expanded = False
        self.hud_pulse = 0.75
        self.hud_opened_at = 0.0
        self._spawn_star_burst()
        self.update()

    def changeEvent(self, event):
        if event.type() == QEvent.Type.ActivationChange and not self.isActiveWindow():
            if self.hud_expanded and not self.menu_open:
                self._collapse_hud()
        super().changeEvent(event)

    # ---------------- Mouse Interaction ----------------
    def enterEvent(self, event):
        self.hovered = True
        self.setCursor(Qt.CursorShape.OpenHandCursor)
        super().enterEvent(event)

    def leaveEvent(self, event):
        self.hovered = False
        self.star_hovered = False
        self.unsetCursor()
        super().leaveEvent(event)

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            pos = event.position()
            if self._star_hit_rect.contains(pos):
                if self.hud_expanded:
                    self._collapse_hud()
                else:
                    self._expand_hud()
                event.accept()
                return
            if self.hud_expanded and self._pill_hit_rect.contains(pos):
                # Clicking inside the expanded pill keeps it open and resets the 8s timer
                self.hud_opened_at = time.time()
                event.accept()
                return
            if self.hud_expanded:
                # Clicking anywhere else inside the pet window collapses the HUD
                self._collapse_hud()
            self.dragging = True
            self.moved_during_drag = False
            self.drag_start_global = event.globalPosition().toPoint()
            self.window_start_pos = self.pos()
            self.setCursor(Qt.CursorShape.ClosedHandCursor)
            event.accept()
        elif event.button() == Qt.MouseButton.RightButton:
            self._show_context_menu(event.globalPosition().toPoint())
            event.accept()

    def mouseMoveEvent(self, event):
        if self.dragging:
            delta = event.globalPosition().toPoint() - self.drag_start_global
            if abs(delta.x()) > 4 or abs(delta.y()) > 4:
                self.moved_during_drag = True
            self.move(self.window_start_pos + delta)
            event.accept()
        else:
            pos = event.position()
            over_star = self._star_hit_rect.contains(pos)
            if over_star != self.star_hovered:
                self.star_hovered = over_star
                self.setCursor(
                    Qt.CursorShape.PointingHandCursor
                    if over_star
                    else Qt.CursorShape.OpenHandCursor
                )
                self.update()

    def mouseReleaseEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton and self.dragging:
            self.dragging = False
            self.setCursor(Qt.CursorShape.OpenHandCursor)
            if not self.moved_during_drag:
                self._on_poke(event.position())
            elif self.dock_mode:
                self._update_anchor_from_current_pos()
            event.accept()

    def _pick_poke_line(self) -> str:
        if not hasattr(self, "_poke_bag") or not self._poke_bag:
            self._poke_bag = list(self.POKE_LINES)
            random.shuffle(self._poke_bag)
            last = getattr(self, "_last_poke_line", "")
            if len(self._poke_bag) > 1 and self._poke_bag[-1] == last:
                self._poke_bag[0], self._poke_bag[-1] = self._poke_bag[-1], self._poke_bag[0]
        line = self._poke_bag.pop()
        self._last_poke_line = line
        return line

    def _on_poke(self, pos: QPointF):
        self.boing_t = 1.0
        self.pet_state["petsCount"] = int(self.pet_state.get("petsCount", 0)) + 1
        if self._resolve_active_skin_key() == "holding":
            self.pet_state["speech"] = random.choice(self.WAITING_LINES)
        else:
            self.pet_state["speech"] = self._pick_poke_line()
        self.speech_until = time.time() + 4.8
        symbols = ["✦", "💜", "✨", "⭐"]
        for i in range(7):
            self.particles.append(Particle(pos.x(), pos.y(), symbols[i % len(symbols)]))
        send_event({"type": "poke", "speech": self.pet_state["speech"]})
        self.update()

    def _show_context_menu(self, global_pos: QPoint):
        self.menu_open = True
        menu = QMenu(self)
        menu.setStyleSheet(
            """
            QMenu {
                background-color: #1e1e2e;
                color: #f3f4f6;
                border: 1px solid rgba(167, 139, 250, 0.45);
                border-radius: 8px;
                padding: 4px;
            }
            QMenu::item {
                padding: 6px 14px;
                border-radius: 5px;
            }
            QMenu::item:selected {
                background-color: rgba(139, 92, 246, 0.35);
            }
            QMenu::item:disabled {
                color: #94a3b8;
            }
            """
        )

        target_label = (
            f"已锁定：{self.target_title[:24]}" if self.target_title else "未检测到 Antigravity 窗口"
        )
        info_act = QAction(target_label, menu)
        info_act.setEnabled(False)
        menu.addAction(info_act)

        sess = self.pet_state.get("session") or {}
        ctx_k = float(sess.get("contextK", 0.0))
        ctx_str = f"{ctx_k / 1000.0:.2f}M" if ctx_k >= 1000.0 else f"{ctx_k:.1f}k"
        hit_pct = int(sess.get("cacheHitPercent", 0))
        stat_act = QAction(f"📊 上下文 {ctx_str} · 缓存命中 {hit_pct}%", menu)
        stat_act.setEnabled(False)
        menu.addAction(stat_act)
        menu.addSeparator()

        dock_action = QAction(
            "✓ 吸附 Antigravity（切软件自动隐身）"
            if self.dock_mode
            else "○ 吸附 Antigravity（切软件自动隐身）",
            menu,
        )
        dock_action.triggered.connect(
            lambda: self.handle_command({"action": "set_dock", "enabled": not self.dock_mode})
        )
        menu.addAction(dock_action)

        snap_action = QAction("🧲 归位到窗口右下角", menu)
        snap_action.triggered.connect(lambda: self.handle_command({"action": "snap_corner"}))
        menu.addAction(snap_action)

        menu.addSeparator()
        skin_menu = menu.addMenu("🎨 切换皮肤")
        for key, label in self.SKIN_LABELS:
            prefix = "✓ " if self.skin_mode == key else "   "
            act = QAction(f"{prefix}{label}", skin_menu)
            act.triggered.connect(
                lambda _c=False, k=key: (
                    self.handle_command({"action": "set_skin", "skin": k}),
                    send_event({"type": "skin", "skin": k}),
                )
            )
            skin_menu.addAction(act)

        size_menu = menu.addMenu("📐 宠物尺寸")
        for label, val in [("小号 (80%)", 0.8), ("标准 (100%)", 1.0), ("大号 (120%)", 1.2)]:
            act = QAction(label, size_menu)
            act.triggered.connect(
                lambda _c=False, v=val: self.handle_command({"action": "set_scale", "scale": v})
            )
            size_menu.addAction(act)

        sim_menu = menu.addMenu("🎭 预览模拟状态")
        for label, act_name in [
            ("+5.2k 模拟对话", "add_tokens"),
            ("配额充裕 (86%)", "preset_full"),
            ("配额偏低 (18%)", "preset_low"),
            ("配额见底 (3%)", "preset_empty"),
        ]:
            act = QAction(label, sim_menu)
            act.triggered.connect(
                lambda _c=False, a=act_name: send_event({"type": "sim", "action": a})
            )
            sim_menu.addAction(act)

        menu.addSeparator()
        hide_action = QAction("✖ 隐藏悬浮小宠物", menu)
        hide_action.triggered.connect(QApplication.quit)
        menu.addAction(hide_action)

        menu.exec(global_pos)
        self.menu_open = False

    # ---------------- Custom Painting ----------------
    def paintEvent(self, _event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        painter.setRenderHint(QPainter.RenderHint.TextAntialiasing, True)
        painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform, True)

        w = self.width()
        h = self.height()
        s = self.scale_factor

        # 1. DSH-style Speech Bubble with directional tail (persistent in holding/waiting mode!)
        now = time.time()
        skin_key_now = self._resolve_active_skin_key()
        bubble_pinned = skin_key_now == "holding" or bool(self.pet_state.get("waitingForUser"))
        speech = self.pet_state.get("speech", "")
        if bubble_pinned and not speech:
            speech = random.choice(self.WAITING_LINES)
            self.pet_state["speech"] = speech
        if speech and (bubble_pinned or now < self.speech_until or self.hovered):
            alpha = 242
            if not bubble_pinned and not self.hovered and self.speech_until - now < 0.8:
                alpha = int(242 * max(0.0, (self.speech_until - now) / 0.8))
            self._draw_dsh_speech_bubble(painter, speech, w, s, alpha)

        # 2. Floating pet sprite with breathing + QQ-bouncy squash-stretch
        float_y = math.sin(self.t) * 4.5 * s
        hover_lift = -3.0 * s if self.hovered else 0.0
        sx, sy = 1.0, 1.0
        if self.boing_t > 0:
            wave = math.sin(self.boing_t * math.pi * 2.5) * self.boing_t * 0.16
            sx = 1.0 + wave
            sy = 1.0 - wave

        center_x = w / 2.0
        center_y = h * 0.54 + float_y + hover_lift

        mood = self.pet_state.get("mood", "happy")
        glow_color = {
            "happy": QColor(139, 92, 246, 58),
            "chill": QColor(59, 130, 246, 52),
            "hungry": QColor(245, 158, 11, 56),
            "exhausted": QColor(239, 68, 68, 48),
        }.get(mood, QColor(139, 92, 246, 58))
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(glow_color)
        aura_r = 54 * s
        painter.drawEllipse(QPointF(center_x, center_y + 4 * s), aura_r, aura_r * 0.82)

        skin_key = self._resolve_active_skin_key()
        pair = self.scaled_skins.get(skin_key)
        pix = (pair[1] if self.flipped_left else pair[0]) if pair else QPixmap()
        if not pix.isNull():
            painter.save()
            painter.translate(center_x, center_y)
            painter.scale(sx, sy)
            p_dpr = pix.devicePixelRatio() or 1.0
            pw = pix.width() / p_dpr
            ph = pix.height() / p_dpr
            if mood == "exhausted" and skin_key != "sleepy":
                painter.setOpacity(0.84)
            painter.drawPixmap(QPointF(-pw / 2.0, -ph / 2.0), pix)
            painter.restore()

        # 3. Twinkling sparkles
        sparkle_alpha = int(120 + 110 * (0.5 + 0.5 * math.sin(self.t * 1.4)))
        painter.setFont(QFont("Segoe UI Symbol", max(8, int(10 * s))))
        painter.setPen(QColor(216, 180, 254, sparkle_alpha))
        painter.drawText(QPointF(center_x - 60 * s, center_y - 34 * s), "✦")
        painter.setPen(QColor(253, 224, 71, 255 - sparkle_alpha // 2))
        painter.drawText(QPointF(center_x + 48 * s, center_y - 26 * s), "✧")

        # 4. Compact Glass HUD pill with rolling numbers
        self._draw_hud_pill(painter, w, h, s)

        # 5. Click particles
        for p in self.particles:
            c = QColor(244, 114, 182, int(255 * max(0.0, p.life)))
            painter.setPen(c)
            painter.setFont(QFont("Segoe UI Emoji", max(9, int(11 * s))))
            painter.drawText(QPointF(p.x, p.y), p.text)

        # 6. Floating '+5.2k' delta popups
        for d in self.deltas:
            c = QColor(d.color.red(), d.color.green(), d.color.blue(), int(255 * max(0.0, d.life)))
            painter.setPen(c)
            painter.setFont(QFont("Segoe UI", max(9, int(11 * s)), QFont.Weight.Bold))
            painter.drawText(QPointF(d.x - 18 * s, d.y), d.text)

    def _draw_dsh_speech_bubble(self, painter: QPainter, text: str, w: int, s: float, alpha: int):
        """
        Pearl-white frosted crystal speech bubble with iridescent sheen & Gemini 4-color
        rainbow border, matching the bottom gemstone star capsule.
        """
        font = QFont("Microsoft YaHei UI")
        font.setPixelSize(max(11, int(round(12.5 * s))))
        font.setWeight(QFont.Weight.Normal)
        font.setStyleStrategy(QFont.StyleStrategy.PreferAntialias)
        painter.setFont(font)
        fm = QFontMetrics(font)

        max_line_w = int(w - 32 * s)
        # Wrap up to 2 clean lines
        lines = []
        cur = ""
        for ch in text:
            if fm.horizontalAdvance(cur + ch) > max_line_w and cur:
                lines.append(cur)
                cur = ch
                if len(lines) == 1:
                    continue
            else:
                cur += ch
        if cur:
            lines.append(cur)
        if len(lines) > 2:
            lines = [lines[0], fm.elidedText("".join(lines[1:]), Qt.TextElideMode.ElideRight, max_line_w)]

        line_h = fm.height() + int(2 * s)
        text_w = max(fm.horizontalAdvance(ln) for ln in lines) if lines else 40
        pad_x = int(12 * s)
        pad_y = int(7 * s)
        bw = min(w - 10, max(int(90 * s), text_w + pad_x * 2))
        bh = len(lines) * line_h + pad_y * 2
        tail_h = int(7 * s)

        # Position bubble neatly centered above the pet's head
        bx = (w - bw) / 2.0
        by = int(4 * s)
        radius = 13.0 * s

        # Tail anchor flips cleanly based on left/right docking
        tail_x = bx + (bw * 0.34 if self.flipped_left else bw * 0.66)
        tail_tip_x = tail_x + (-5 * s if self.flipped_left else 5 * s)
        fade = max(0.0, min(1.0, alpha / 242.0))

        # Unified bubble + tail path
        bubble_path = QPainterPath()
        bubble_path.addRoundedRect(QRectF(bx, by, bw, bh), radius, radius)

        tail_poly = QPolygonF(
            [
                QPointF(tail_x - 6 * s, by + bh - 1.5),
                QPointF(tail_x + 6 * s, by + bh - 1.5),
                QPointF(tail_tip_x, by + bh + tail_h),
            ]
        )
        tail_path = QPainterPath()
        tail_path.addPolygon(tail_poly)
        unified = bubble_path.united(tail_path)

        # 1. Soft colored ambient shadow matching the bottom crystal capsule
        painter.save()
        painter.translate(0, 2.5 * s)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QColor(79, 70, 229, int(54 * fade)))
        painter.drawPath(unified)
        painter.restore()

        # 2. Soft lavender-to-pink frosted crystal fill (matching sidebar theme)
        pearl_bg = QLinearGradient(bx, by, bx + bw, by + bh + tail_h)
        pearl_bg.setColorAt(0.0, QColor(246, 240, 255, int(246 * fade)))
        pearl_bg.setColorAt(0.52, QColor(238, 231, 254, int(244 * fade)))
        pearl_bg.setColorAt(1.0, QColor(250, 235, 252, int(248 * fade)))
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(pearl_bg)
        painter.drawPath(unified)

        # 3. Inner pastel lavender-blue-pink sheen + crisp top glass gloss (clipped to bubble)
        painter.save()
        painter.setClipPath(unified)

        irid = QLinearGradient(bx, by, bx + bw, by)
        irid.setColorAt(0.0, QColor(196, 181, 253, int(52 * fade)))
        irid.setColorAt(0.5, QColor(191, 219, 254, int(48 * fade)))
        irid.setColorAt(1.0, QColor(249, 168, 212, int(46 * fade)))
        painter.setBrush(irid)
        painter.drawRect(QRectF(bx, by, bw, bh + tail_h))

        top_gloss = QLinearGradient(bx, by, bx, by + bh * 0.42)
        top_gloss.setColorAt(0.0, QColor(255, 255, 255, int(115 * fade)))
        top_gloss.setColorAt(1.0, QColor(255, 255, 255, 0))
        painter.setBrush(top_gloss)
        painter.drawRect(QRectF(bx, by, bw, bh * 0.42))

        painter.restore()

        # 4. Vivid Gemini 4-color prismatic rainbow border along bubble + tail
        border_grad = QLinearGradient(bx, by, bx + bw, by + bh)
        ba = int(235 * fade)
        border_grad.setColorAt(0.0, QColor(245, 158, 11, ba))
        border_grad.setColorAt(0.28, QColor(16, 185, 129, ba))
        border_grad.setColorAt(0.62, QColor(59, 130, 246, ba))
        border_grad.setColorAt(0.86, QColor(139, 92, 246, ba))
        border_grad.setColorAt(1.0, QColor(239, 68, 68, ba))
        painter.setBrush(Qt.BrushStyle.NoBrush)
        painter.setPen(QPen(border_grad, 1.75))
        painter.drawPath(unified)

        # 5. High-contrast crisp dark-indigo text inside bubble
        painter.setPen(QColor(23, 21, 56, int(255 * fade)))
        align = (
            Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter
            if self.flipped_left and len(lines) > 1
            else Qt.AlignmentFlag.AlignCenter
        )
        for idx, ln in enumerate(lines):
            y_line = by + pad_y + idx * line_h
            painter.drawText(
                QRectF(bx + pad_x, y_line, bw - pad_x * 2, line_h),
                align,
                ln,
            )

    @staticmethod
    def _ease_out_back(x: float) -> float:
        c1 = 2.05
        c3 = c1 + 1.0
        t = max(0.0, min(1.0, x))
        return 1.0 + c3 * ((t - 1.0) ** 3) + c1 * ((t - 1.0) ** 2)

    @staticmethod
    def _ease_in_out_cubic(x: float) -> float:
        t = max(0.0, min(1.0, x))
        return 4 * t * t * t if t < 0.5 else 1 - ((-2 * t + 2) ** 3) / 2

    def _draw_gemini_star(self, painter: QPainter, cx: float, cy: float, r: float, angle_deg: float, pct: int):
        """
        HiDPI custom Gemini gemstone star (assets/star.png) with luxury effects:
        - Subtle, steady Easter-egg status aura behind the star
        - Graceful dual-ring pulse on click + 4-color Gemini stardust burst
        - Periodic delicate diagonal light shimmer sweeping across the gem
        """
        self._star_center = QPointF(cx, cy)

        # 1. Subtle, steady Easter-egg status aura (no pulsing/breathing)
        if pct >= 60:
            aura_inner = QColor(167, 139, 250, 72)
            aura_outer = QColor(139, 92, 246, 0)
        elif pct >= 15:
            aura_inner = QColor(245, 158, 11, 78)
            aura_outer = QColor(245, 158, 11, 0)
        else:
            aura_inner = QColor(239, 68, 68, 82)
            aura_outer = QColor(239, 68, 68, 0)

        aura_r = r * (1.58 if self.star_hovered else 1.38)
        rad = QRadialGradient(cx, cy, aura_r)
        rad.setColorAt(0.0, aura_inner)
        rad.setColorAt(1.0, aura_outer)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(rad)
        painter.drawEllipse(QPointF(cx, cy), aura_r, aura_r)

        # 2. Dual-ring starlight pulse on expand/collapse
        if self.hud_pulse > 0.01:
            p = 1.0 - self.hud_pulse
            pulse_r1 = r * (0.95 + p * 1.65)
            pulse_r2 = r * (0.8 + p * 1.15)
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.setPen(QPen(QColor(96, 165, 250, int(185 * self.hud_pulse)), 1.5))
            painter.drawEllipse(QPointF(cx, cy), pulse_r1, pulse_r1)
            painter.setPen(QPen(QColor(248, 250, 252, int(130 * self.hud_pulse)), 1.0))
            painter.drawEllipse(QPointF(cx, cy), pulse_r2, pulse_r2)

        # 3. Draw HiDPI gemstone star PNG (clean & serene, no periodic white shimmer)
        painter.save()
        painter.translate(cx, cy)
        painter.rotate(angle_deg)
        hover_scale = 1.14 if self.star_hovered else 1.0
        painter.scale(hover_scale, hover_scale)

        if not self.star_pixmap.isNull():
            p_dpr = self.star_pixmap.devicePixelRatio() or 1.0
            sw = self.star_pixmap.width() / p_dpr
            sh = self.star_pixmap.height() / p_dpr
            painter.drawPixmap(QPointF(-sw / 2.0, -sh / 2.0), self.star_pixmap)
        else:
            # Fallback vector star if star.png is missing
            c = r * 0.18
            star_path = QPainterPath()
            star_path.moveTo(0, -r)
            star_path.quadTo(c, -c, r, 0)
            star_path.quadTo(c, c, 0, r)
            star_path.quadTo(-c, c, -r, 0)
            star_path.quadTo(-c, -c, 0, -r)
            star_path.closeSubpath()
            g = QLinearGradient(-r, -r, r, r)
            g.setColorAt(0.0, QColor("#38bdf8"))
            g.setColorAt(0.5, QColor("#a855f7"))
            g.setColorAt(1.0, QColor("#f472b6"))
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(g)
            painter.drawPath(star_path)

        painter.restore()

        # 4. 4-color Gemini stardust sparks bursting outward on toggle
        for sp in self.star_sparks:
            alpha = int(255 * max(0.0, sp.life))
            col = QColor(sp.color.red(), sp.color.green(), sp.color.blue(), alpha)
            sr = sp.size * (0.55 + 0.45 * sp.life)
            sc = sr * 0.22
            spark_path = QPainterPath()
            spark_path.moveTo(sp.x, sp.y - sr)
            spark_path.quadTo(sp.x + sc, sp.y - sc, sp.x + sr, sp.y)
            spark_path.quadTo(sp.x + sc, sp.y + sc, sp.x, sp.y + sr)
            spark_path.quadTo(sp.x - sc, sp.y + sc, sp.x - sr, sp.y)
            spark_path.quadTo(sp.x - sc, sp.y - sc, sp.x, sp.y - sr)
            spark_path.closeSubpath()
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(col)
            painter.drawPath(spark_path)

    @staticmethod
    def _build_extruded_capsule_path(
        x: float, y: float, w: float, h: float, r_left: float, r_right: float
    ) -> QPainterPath:
        """
        Asymmetric capsule: full pill semicircle on the left, tight flat-ish corners on the right
        so the right edge tucks seamlessly behind the center of the Gemini gemstone star.
        """
        rl = min(r_left, h / 2.0, w / 2.0)
        rr = min(r_right, h / 2.0, max(0.0, w - rl))
        path = QPainterPath()
        path.moveTo(x + rl, y)
        path.lineTo(x + w - rr, y)
        if rr > 0.1:
            path.arcTo(QRectF(x + w - 2 * rr, y, 2 * rr, 2 * rr), 90, -90)
        else:
            path.lineTo(x + w, y)
        path.lineTo(x + w, y + h - rr)
        if rr > 0.1:
            path.arcTo(QRectF(x + w - 2 * rr, y + h - 2 * rr, 2 * rr, 2 * rr), 0, -90)
        else:
            path.lineTo(x + w, y + h)
        path.lineTo(x + rl, y + h)
        path.arcTo(QRectF(x, y + h - 2 * rl, 2 * rl, 2 * rl), 270, -90)
        path.lineTo(x, y + rl)
        path.arcTo(QRectF(x, y, 2 * rl, 2 * rl), 180, -90)
        path.closeSubpath()
        return path

    def _draw_hud_pill(self, painter: QPainter, w: int, h: int, s: float):
        pct = int(round(self.display_pct))
        week_pct = int(round(self.display_week_pct))
        prefix_text = "5h/week "
        value_text = f"{pct}%/{week_pct}%"

        prefix_font = QFont("Segoe UI")
        prefix_font.setPixelSize(max(10, int(round(11.0 * s))))
        prefix_font.setWeight(QFont.Weight.Normal)
        prefix_font.setStyleStrategy(QFont.StyleStrategy.PreferAntialias)

        value_font = QFont("Segoe UI")
        value_font.setPixelSize(max(11, int(round(12.2 * s))))
        value_font.setWeight(QFont.Weight.Bold)
        value_font.setStyleStrategy(QFont.StyleStrategy.PreferAntialias)
        fm_pre = QFontMetrics(prefix_font)
        fm_val = QFontMetrics(value_font)
        tw = fm_pre.horizontalAdvance(prefix_text) + fm_val.horizontalAdvance(value_text)

        # Sleek 24px capsule paired with a slightly taller 38px gemstone star so the star
        # gracefully overlaps and covers the capsule's entire right edge!
        pill_h = int(24 * s)
        py = h - pill_h - int(16 * s)
        star_r = 18.0 * s

        # Full visual group (capsule + right half of star) is dead-centered under the pet
        side_margin = int(12 * s)
        full_left = float(side_margin)
        star_cx = float(w - side_margin) - star_r * 0.72
        star_cy = py + pill_h / 2.0

        # Capsule's right edge terminates cleanly at star_cx (completely tucked under the gem core!)
        right_edge = star_cx
        full_pill_w = max(20.0, right_edge - full_left)

        # Generous hit box for clicking the 4-pointed star
        hit_r = star_r + 5 * s
        self._star_hit_rect = QRectF(star_cx - hit_r, star_cy - hit_r, hit_r * 2, hit_r * 2)

        # Compute eased expansion progress (elastic OutBack on open, smooth InOutCubic on close)
        eased = (
            self._ease_out_back(self.hud_anim)
            if self.hud_expanded
            else self._ease_in_out_cubic(self.hud_anim)
        )
        cur_w = max(0.0, full_pill_w * eased)

        if self.hud_anim > 0.01 and cur_w > 8.0:
            px = max(4.0, right_edge - cur_w)
            draw_w = right_edge - px
            rect = QRectF(px, py, draw_w, pill_h)
            self._pill_hit_rect = rect
            fade = min(1.0, self.hud_anim * 1.4)

            r_left = pill_h / 2.0
            r_right = 2.0 * s

            # 1. Soft colored ambient shadow beneath the bright crystal capsule
            shadow_path = self._build_extruded_capsule_path(
                px, py + 2.4 * s, draw_w, pill_h, r_left, r_right
            )
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(79, 70, 229, int(52 * fade)))
            painter.drawPath(shadow_path)

            # 2. Soft lavender-to-pink frosted crystal body (extruding out of the star!)
            clip_path = self._build_extruded_capsule_path(
                px, py, draw_w, pill_h, r_left, r_right
            )

            pearl_bg = QLinearGradient(px, py, right_edge, py + pill_h)
            pearl_bg.setColorAt(0.0, QColor(246, 240, 255, int(246 * fade)))
            pearl_bg.setColorAt(0.52, QColor(238, 231, 254, int(244 * fade)))
            pearl_bg.setColorAt(1.0, QColor(250, 235, 252, int(248 * fade)))
            painter.setBrush(pearl_bg)
            painter.setPen(Qt.PenStyle.NoPen)
            painter.drawPath(clip_path)

            # Clip inner details cleanly to the expanding capsule
            painter.save()
            painter.setClipPath(clip_path)

            # 3. Soft lavender-blue-pink iridescent sheen inside the frosted glass
            irid = QLinearGradient(px, py, right_edge, py)
            irid.setColorAt(0.0, QColor(196, 181, 253, int(52 * fade)))
            irid.setColorAt(0.5, QColor(191, 219, 254, int(48 * fade)))
            irid.setColorAt(1.0, QColor(249, 168, 212, int(46 * fade)))
            painter.setBrush(irid)
            painter.drawRect(rect)

            # Crisp white glass top gloss reflection
            top_gloss = QLinearGradient(px, py, px, py + pill_h * 0.48)
            top_gloss.setColorAt(0.0, QColor(255, 255, 255, int(165 * fade)))
            top_gloss.setColorAt(1.0, QColor(255, 255, 255, 0))
            painter.setBrush(top_gloss)
            painter.drawRect(QRectF(px, py, draw_w, pill_h * 0.46))

            # 4. Vivid 4-color Gemini progress hairline along the bottom edge
            bar_margin_l = 12 * s
            bar_margin_r = 8 * s
            usable_bar = max(0.0, draw_w - bar_margin_l - bar_margin_r)
            bar_w = usable_bar * max(0.04, min(1.0, self.display_pct / 100.0))
            if bar_w > 2.0:
                grad = QLinearGradient(px + bar_margin_l, 0, px + bar_margin_l + usable_bar, 0)
                if pct >= 60:
                    grad.setColorAt(0.0, QColor(245, 158, 11, int(235 * fade)))
                    grad.setColorAt(0.33, QColor(16, 185, 129, int(235 * fade)))
                    grad.setColorAt(0.68, QColor(59, 130, 246, int(240 * fade)))
                    grad.setColorAt(1.0, QColor(239, 68, 68, int(235 * fade)))
                elif pct >= 15:
                    grad.setColorAt(0.0, QColor(245, 158, 11, int(240 * fade)))
                    grad.setColorAt(1.0, QColor(234, 88, 12, int(240 * fade)))
                else:
                    grad.setColorAt(0.0, QColor(239, 68, 68, int(245 * fade)))
                    grad.setColorAt(1.0, QColor(220, 38, 38, int(245 * fade)))
                painter.setPen(Qt.PenStyle.NoPen)
                painter.setBrush(grad)
                painter.drawRoundedRect(
                    QRectF(px + bar_margin_l, py + pill_h - 3.2 * s, bar_w, 2.0 * s),
                    1.0 * s,
                    1.0 * s,
                )

            # 5. Crisp dark-indigo two-tone typography centered in the visible area left of the star
            text_alpha = int(255 * max(0.0, min(1.0, (self.hud_anim - 0.3) / 0.55)))
            if text_alpha > 4:
                avail_w = max(0.0, draw_w - star_r * 0.65 - 12 * s)
                start_x = px + 9 * s + max(0.0, (avail_w - tw) / 2.0)
                pre_w = fm_pre.horizontalAdvance(prefix_text)
                val_w = fm_val.horizontalAdvance(value_text)

                painter.setFont(prefix_font)
                painter.setPen(QColor(71, 85, 105, text_alpha))
                painter.drawText(
                    QRectF(start_x, py - 0.5 * s, pre_w + 2, pill_h - 2 * s),
                    Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft,
                    prefix_text,
                )

                painter.setFont(value_font)
                painter.setPen(QColor(30, 27, 75, text_alpha))
                painter.drawText(
                    QRectF(start_x + pre_w, py - 1 * s, val_w + 4, pill_h - 2 * s),
                    Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft,
                    value_text,
                )

            painter.restore()

            # 6. Vivid prismatic Gemini 4-color rainbow border (tucked under the star on the right)
            border_grad = QLinearGradient(px, py, right_edge, py + pill_h)
            ba = int(235 * fade)
            border_grad.setColorAt(0.0, QColor(245, 158, 11, ba))
            border_grad.setColorAt(0.28, QColor(16, 185, 129, ba))
            border_grad.setColorAt(0.62, QColor(59, 130, 246, ba))
            border_grad.setColorAt(0.86, QColor(139, 92, 246, ba))
            border_grad.setColorAt(1.0, QColor(239, 68, 68, ba))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.setPen(QPen(border_grad, 1.9))
            painter.drawPath(clip_path)
        else:
            self._pill_hit_rect = QRectF()

        # Draw the Gemini 4-pointed star on top of the right edge, rotating 0° -> 90° with elastic settle
        star_angle = 90.0 * (
            self._ease_out_back(self.hud_anim)
            if self.hud_expanded
            else self._ease_in_out_cubic(self.hud_anim)
        )
        self._draw_gemini_star(painter, star_cx, star_cy, star_r, star_angle, pct)


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser()
    parser.add_argument("--image", default="", help="Fallback path to pet.png")
    parser.add_argument("--skins-dir", default="", help="Directory containing skin PNGs")
    parser.add_argument("--star", default="", help="Path to custom Gemini star PNG")
    parser.add_argument("--skin", default="auto", help="Initial skin mode")
    parser.add_argument("--no-dock", action="store_true", help="Start in free-float mode")
    args = parser.parse_args()

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)

    win = FloatingPetWindow(
        image_path=args.image,
        skins_dir=args.skins_dir,
        star_path=args.star,
        dock_mode=not args.no_dock,
        skin_mode=args.skin,
    )

    bridge = StdinBridge()
    bridge.state_received.connect(win.apply_external_state)
    bridge.command_received.connect(win.handle_command)
    bridge.parent_closed.connect(app.quit)
    bridge.start()

    win.show()
    send_event({"type": "ready"})
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
