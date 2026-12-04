---
name: sync-quota
description: 立即刷新 Gemini 小宠物的 5h / week 实时配额快照。当用户说“刷新小宠物配额”“同步小宠物配额”或点击侧边栏“同步”按钮时触发。
---

# 同步 Gemini 小宠物配额

运行以下单行命令刷新 `live_snapshot.json`（不加 `--if-stale`，强制立即刷新），然后用一句简短的话告知用户刷新完成：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\antigravity-pet\dist\hook_sync.cjs" --quiet
```
