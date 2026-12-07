<p align="left">
  <img src="./icon.svg" width="56" height="56" alt="dsh-captions pixel-art whale with soundwave ring" />
</p>

# dsh-captions

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](./LICENSE)
[![Platform: Windows 11](https://img.shields.io/badge/Platform-Windows%2011%2022H2%2B-111114.svg)](#环境要求)
[![DSH Plugin](https://img.shields.io/badge/DeepSeek%20Harness-Plugin-111114.svg)](#安装方式)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-111114.svg)](#常用开发命令)

**面向 DeepSeek Harness (`dsh`) 的超轻量独立实时双语桌面字幕与 AI 流式翻译插件。**

静默桥接 Windows 11 原生离线实时字幕（`LiveCaptions.exe`，零显存占用、系统音频与麦克风全场景通用），直接调用 **DSH 内置及已安装插件的所有可用大模型** 进行上下文感知流式翻译；采用与 [`dsh-lite`](https://github.com/sunclxxx/dsh-lite) 一脉相承的 Codex 极简中性单色设计与像素风声波小鲸鱼标识，在桌面提供高分屏原生置顶双语悬浮窗与快捷设置弹窗，并与 **DSH「设置 → 实时字幕」** 页面实时双向同步。

---

## 核心特性

- **共享 DSH 全部可用模型 + 动态 `reasoningEffort` 调节**：
  - 自动枚举 `ctx.llm` 下所有已登录或已配置服务商与模型（DeepSeek 官方账号、DeepSeek API Key、第三方插件模型等），免重复配置 Key；
  - 动态发现每个模型的 `reasoning.efforts` 思考强度档位，支持 **「自动（最低延迟优先）」**、**「跟随模型默认」** 或自由指定任意思考档位；中高思考档位自动放宽输出上限并流式剥离 `<think>` 过程。
- **原生桌面双语悬浮窗 + 悬停工具栏 & 快捷设置弹窗**：
  - 基于纯 Win32 `UpdateLayeredWindow` + GDI+ 渲染，支持 Per-Monitor v2 高分屏自适应缩放与圆角半透明毛玻璃质感（跟随 DSH 深浅色 / 沉浸影院深色 / 磨砂浅色），左上角内置像素对齐的深浅色自适应「像素风 DSH 小鲸鱼 + 环绕声波」图标；
  - 鼠标悬停悬浮窗顶部即浮现极简矢量工具栏（`A-` / `A+`、排版切换、AI 翻译开关、水平居中、齿轮快捷设置、穿透锁定、关闭）；
  - **独立纯图标解锁伴随窗**：锁定后主字幕窗全程保持纯 `WS_EX_TRANSPARENT` 鼠标穿透（零闪烁、不抢焦点），右上角保留紧凑的 `24×24` 纯锁形图标按钮（静置低干扰幽灵锁 / 悬停字幕显开锁 / 悬停按钮反色高亮），随时一键点击解锁；
  - 支持左/右边缘 7px 拖拽实时调整宽度（`420–1600px`）与居中磁吸参考线，点击齿轮即可呼出统一 Codex 圆角卡片风格的原生 **`QuickSettingsPopup`** 快捷设置弹窗，修改实时双向同步至 DSH。
- **超轻量化、低占用 & 零外部依赖**：
  - 严格零外部运行时依赖，按需调用系统自带 `.NET Framework 4.x` 64 位 `csc.exe` 编译为约 `90 KB` 单文件 `DshCaptions.exe`；
  - 空闲 CPU `0%`、工作集内存约 `4 MB`（关闭弹窗与解锁后自动 `TrimMemory` 回收），停止即干净退出、`0 MB` 常驻。
- **Win11 系统实时字幕无感 UIA 桥接**：
  - 自动唤醒并将 Windows 11 原生 `LiveCaptions.exe` 窗口静默移出可视区隐藏，通过 UI Automation 低功耗退避轮询读取滚动识别文本与智能断句（遇到首次下载离线语音包同意提示时自动显现，避免阻断引导）。
- **DSH 设置页实时字幕流与多格式导出**：
  - 在 **DSH「设置 → 实时字幕」** 中提供完整的实时 SSE 双语字幕流（含断线自动重连同步与智能滚动 / `↓ 回到底部`）、自定义术语提示词（自动防抖保存）、测试翻译、`重编悬浮窗`、单条与全文一键复制，以及导出 `.srt` / `.md` / `.txt`；
  - 完美搭配 [`dsh-lite`](https://github.com/sunclxxx/dsh-lite)：关闭前端窗口释放内存后，后台识别与桌面双语悬浮窗依然持续运行。

---

## 环境要求

- **Windows 11 22H2 及以上版本 (x64)**（系统内置 `LiveCaptions.exe` 与 `.NET Framework 4.x` `csc.exe`）
- **Node.js** `>= 20`
- 已全局安装官方 CLI：`npm install -g @deepseek-ai/dsh@latest`

---

## 安装方式

一行命令安装到 `dsh` 的 `web` Profile（同时适用于 `dsh web` 与 `dsh-lite`）：

```bash
dsh plugin --profile web add github:sunclxxx/dsh-captions
```

如需从本地克隆目录安装：

```bash
git clone https://github.com/sunclxxx/dsh-captions.git
cd dsh-captions
dsh plugin --profile web add "file:."
```

安装完成后重启 `dsh web`（或右键 `dsh-lite` 托盘图标 → **「重启服务」**），打开 **设置 → 实时字幕** 即可开启使用。

> **提示**：`desktop` Profile 由 DSH Electron 桌面端内部管理，请通过 Electron 应用内插件管理安装或使用 `dsh web` / `dsh-lite`。

---

## 悬浮窗与首次使用指南

1. **首次开启离线语音识别**：
   - 点击 DSH「设置 → 实时字幕」顶部的 **「开启实时字幕」**；
   - 若当前 Windows 11 尚未下载对应语言的离线语音包，插件会自动放行系统原生提示窗口，请点击系统提示中的「同意 / 下载」完成初始化，之后原生字幕条会自动静默隐藏。
2. **悬浮窗直接操作（无需切回 DSH）**：
   - **移动与缩放**：拖动卡片主体任意位置即可自由摆放（自动记忆多屏坐标，点击工具栏居中或 DSH「重置位置」可回到屏幕底部中央）；拖动卡片左/右边缘可直接调整宽度；
   - **悬停控制栏**：鼠标移入悬浮窗顶部即浮现快捷图标栏（`A-` / `A+`、排版切换、AI 翻译开关、水平居中、快捷设置齿轮、锁定穿透、关闭）；
   - **锁定与解锁**：开启鼠标穿透后，鼠标点击直接穿透字幕操作底层视频或游戏；点击悬浮窗**右上角锁形图标**即可随时解锁恢复交互。

---

## 项目结构

```text
dsh-captions/
├── icon.svg               # 像素风 DSH 小鲸鱼 + 环绕声波插件图标（40×40 crispEdges）
├── package.json           # DSH 插件清单（零外部运行时依赖）
├── cordis.patch.yml       # Cordis 挂载补丁
├── bin/
│   └── dsh-captions.js    # CLI（build / status）
├── lib/
│   ├── index.js           # DSH 后端服务、HTTP/SSE 路由、串行翻译队列与 IPC 协调
│   ├── client.js          # DSH「设置 → 实时字幕」原生 Codex 风格 React 面板
│   ├── translator.js      # 全模型发现、动态 reasoningEffort 路由、流式翻译与缓存
│   ├── segmenter.js       # 多语种智能断句、静音 flush 与空闲占位过滤
│   ├── runtime-builder.js # 64 位 csc.exe 按需编译、源码指纹与占用安全检测
│   └── defaults.js        # 配置清洗、原子持久化与 SRT / MD / TXT 导出
├── native/
│   └── DshCaptions.cs     # 原生 Win11 LiveCaptions UIA 桥接、分层悬浮窗、解锁伴随窗与快捷设置弹窗
└── test/
    └── plugin.test.mjs    # 6 套件 / 20 项单元与集成测试
```

---

## 常用开发命令

```bash
npm test                        # 运行全套单元测试与集成测试
node bin/dsh-captions.js build  # 编译或重编 ~/.dsh/dsh-captions/DshCaptions.exe
node bin/dsh-captions.js status # 查看编译状态与当前配置
```

---

## 常见问题排查

- **系统提示下载语音包或需要切换麦克风 / 识别语言**：
  在 DSH 设置页或悬浮窗快捷设置中临时关闭 **「静默隐藏系统原生字幕条」**，系统原生设置栏会立即显现，调整完毕后再重新开启即可。
- **执行 `build` 或「重编悬浮窗」返回 `pendingRestart`（退出码 `2`）**：
  表示当前正在运行的 `DshCaptions.exe` 进程占用了目标可执行文件，请先停止实时字幕（或关闭悬浮窗）后再次启动或重新编译即可生效。
- **思考模型翻译延迟偏高**：
  在「思考强度 (Reasoning Effort)」中选择 **「自动 · 最低延迟」** 或更低档位（如 `off` / `low`），可显著降低首字响应时间。

---

## 许可证

[MIT](./LICENSE)
