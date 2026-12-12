<p align="left">
  <img src="./icon.svg" width="56" height="56" alt="dsh-captions pixel-art whale with soundwave ring" />
</p>

# dsh-captions

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](./LICENSE)
[![Platform: Windows 11](https://img.shields.io/badge/Platform-Windows%2011%2022H2%2B-111114.svg)](#环境要求)
[![DSH Plugin](https://img.shields.io/badge/DeepSeek%20Harness-Plugin-111114.svg)](#安装方式)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-111114.svg)](#常用开发命令)

**面向 DeepSeek Harness (`dsh`) 的实时双语字幕与流式翻译插件。**

Windows 11 实时字幕在本机把系统音频识别为文字，麦克风可在系统字幕菜单中开启。插件读取识别文本，将双语字幕显示在桌面置顶悬浮窗和 **DSH「设置 → 实时字幕」** 页面。开启 AI 翻译后，字幕原文、选定的上下文和术语提示会交给所选 DSH 模型。云端或本地推理由该模型的服务商配置决定。[Windows 实时字幕说明](https://support.microsoft.com/en-us/accessibility/windows/use-live-captions-to-better-understand-audio)

**0.2.0** 增加了实时优先模式、短句预译、两项时间调节和单句耗时统计。已有设置继续生效。参见[延迟调节](#延迟调节)和[测试与局限](./docs/实时字幕项目评估.md)。

---

## 核心特性

- **复用 DSH 模型和思考档位**
  - 从 `ctx.llm` 枚举已注册服务商和模型，复用 DSH 的账号与凭据。若服务商接受目录之外的模型，在网页设置中选择该服务商的「输入模型 ID…」即可指定。手选服务商下线时会提示重新选择。[DSH 模型服务接口](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm/README.md)
  - 支持自动选择低思考档位、跟随模型默认设置或指定模型支持的档位。流式输出会过滤思考内容。实际可调用的模型取决于 DSH 适配器、账号权限和模型的文本输出能力。
- **桌面双语悬浮窗**
  - 支持高分屏缩放、跟随 DSH 主题、影院深色和磨砂浅色。拖动两侧边缘可调整宽度（420–1600 px）。悬停工具栏的齿轮可打开快捷设置，改动会同步至 DSH。
  - 锁定后鼠标可以穿透字幕操作底层应用，右上角保留解锁按钮。
- **运行与资源占用**
  - 插件本身没有额外的 npm 运行时依赖。首次启动或原生源码变更时使用系统的 64 位 .NET Framework 编译器生成 `DshCaptions.exe`。
  - 停止字幕会退出悬浮窗，桥接只关闭自己启动的系统字幕进程。实际资源占用涉及 DSH 宿主、系统识别引擎和悬浮窗三个部分。
- **系统字幕与历史记录**
  - 使用 UI Automation 读取 Windows 实时字幕的滚动文本。默认隐藏系统字幕条，首次下载语音包时会显示系统提示。
  - 设置页支持实时同步、断线重连、术语提示、测试翻译、复制和导出 `.srt` / `.md` / `.txt`。使用 [`dsh-lite`](https://github.com/sunclxxx/dsh-lite) 时，只要后台服务还在运行，关闭前端窗口后桌面字幕仍可继续显示。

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

## 延迟调节

打开 **DSH → 设置 → 实时字幕**。看直播时，如果原文已经出现、待译句数却不断增加，可以打开 **实时优先**。会议或技术讲座更依赖上下文时，建议沿用默认逐句翻译。

| 选项 | 默认值 | 如何选择 |
| --- | --- | --- |
| 实时优先 | 关闭 | 开启后，积压时一边按顺序补译，一边翻译最新的待译定稿，最多同时翻译两句。历史和导出仍按发言排序。最新一句可能只能参考前文原文，服务商也可能限制并发。悬浮窗的齿轮菜单同样可切换。 |
| 说话过程中实时草稿预译 | 开启 | 翻译队列空闲时，带句尾标点的短句可直接预译。无标点的短语从两个字符起，稳定约 300 ms 后可预译。原文完全一致时，定稿沿用预译请求或结果。识别持续变化时可能产生多次请求，按量付费时可关闭。 |
| 停顿定稿时间 | 1300 ms | 可调 500–5000 ms。调短能让句尾更快进入历史，也更容易把句中停顿切开。 |
| 预译最小间隔 | 750 ms | 可调 300–3000 ms。限制两次预译请求之间的间隔，调大可减少请求。 |

鼠标移到已完成字幕的模型名上，可查看从原文首次到达到首段译文、排队、模型首字和模型完成各项耗时。原文到译文包含等待断句或预译的时间，计时从插件收到系统文本开始。系统识别和屏幕绘制时间另计。

## 项目结构

```text
dsh-captions/
├── icon.svg               # 像素风 DSH 小鲸鱼 + 环绕声波插件图标（40×40 crispEdges）
├── package.json           # DSH 插件清单（零外部运行时依赖）
├── cordis.patch.yml       # Cordis 挂载补丁
├── bin/
│   └── dsh-captions.js    # CLI（build / status）
├── lib/
│   ├── index.js           # DSH 后端服务、HTTP/SSE 路由、翻译调度与 IPC 协调
│   ├── client.js          # DSH「设置 → 实时字幕」原生 Codex 风格 React 面板
│   ├── translator.js      # 全模型发现、动态 reasoningEffort 路由、流式翻译与缓存
│   ├── segmenter.js       # 多语种智能断句、静音 flush 与空闲占位过滤
│   ├── runtime-builder.js # 64 位 csc.exe 按需编译、源码指纹与占用安全检测
│   └── defaults.js        # 配置清洗、原子持久化与 SRT / MD / TXT 导出
├── native/
│   └── DshCaptions.cs     # 原生 Win11 LiveCaptions UIA 桥接、分层悬浮窗、解锁伴随窗与快捷设置弹窗
└── test/
    ├── benchmark.mjs      # 短句和连续讲话的本地延迟对照
    ├── host-harness.mjs   # 模拟 DSH 宿主、模型和悬浮窗输入
    └── plugin.test.mjs    # 断句、翻译、宿主、原生桥接、设置页和导出的回归测试
```

---

## 常用开发命令

```bash
npm test                        # 运行全套单元测试与集成测试
npm run benchmark               # 回放固定字幕和模拟模型流，不需要云端账号
node bin/dsh-captions.js build  # 编译或重编 ~/.dsh/dsh-captions/DshCaptions.exe
node bin/dsh-captions.js status # 查看编译状态与当前配置
```

---

## 常见问题排查

- **系统提示下载语音包或需要切换麦克风 / 识别语言**：
  在 DSH 设置页或悬浮窗快捷设置中临时关闭 **「静默隐藏系统原生字幕条」**，系统原生设置栏会立即显现，调整完毕后再重新开启即可。
- **执行 `build` 或「重编悬浮窗」返回 `pendingRestart`（退出码 `2`）**：
  表示当前正在运行的 `DshCaptions.exe` 进程占用了目标可执行文件，请先停止实时字幕（或关闭悬浮窗）后再次启动或重新编译即可生效。
- **原文或译文出现得慢**
  先看原文。原文为空时，可显示系统字幕条，检查语音包、识别语言和音频输入。「源语言提示」只传给翻译模型。原文正常时，查看设置页的模型首字、完成耗时和待译句数，将鼠标停在已完成记录的模型名称上可以查看该句的排队耗时。连续积压时可改用该服务商的较低思考档位，或手选响应更快的模型。
- **模型选择与字幕历史**
  自动模式优先参考 DSH 默认模型，在默认模型是推理专用模型且偏好低思考时，会尝试同服务商的快速模型。手动模式固定服务商和模型 ID。连续识别时，定稿按句翻译，前文可提供最多 8 句上下文。关闭翻译会取消待译任务。停止字幕会收下最后一条原文。历史保存在宿主内存中，默认保留 200 条，页面显示最近 120 条。导出覆盖当前保留的记录，并采用已完成的译文。SRT 从第一条保留字幕开始计时，使用系统字幕文本到达的时间估算。

---

## 许可证

[MIT](./LICENSE)
