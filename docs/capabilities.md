# Cubase LE 16 本机能力实测报告（`docs/capabilities.md`）

探测时间：2026-12-22
实机环境：Windows（主屏 `2560x1440`, `96 dpi`），中文 **Cubase LE 16**（`C:\Program Files\Steinberg\Cubase 16\Cubase 16.exe`，文件版本 `16.0.10.208`）。
探测工程：`G:\work\cubase-mcp\runs\probe_copy\Hoshi_Native_probe.cpr`（仅操作副本，未触碰源工程及账号/许可文件）。

---

## 1. 关键权限发现：UIPI Integrity Level（不提权原则）

本机实测发现一个决定整体架构的系统权限事实：

| 进程 | Mandatory Integrity Level | 与 Cubase LE 16 UIPI 兼容性 |
| --- | --- | --- |
| `Cubase 16.exe` (PID 37148) | `High` (`S-1-16-12288`) | 目标进程 |
| `powershell.exe` | `High` (`S-1-16-12288`) | ✅ 兼容（`PrintWindow` / `PostMessage` / `SendMessage` / `GetMenu` 均成功） |
| `G:\node.exe` (v24.20.0) | `High` (`S-1-16-12288`) | ✅ 兼容，且子进程 `powershell.exe` 继承同级权限 |
| `python.exe` / `.venv\Scripts\python.exe` | `Low` (`S-1-16-4096`) | ❌ 被 Windows UIPI 拦截（`PrintWindow` 返回 `ERROR_ACCESS_DENIED = 5`） |

**架构决策（零提权、零绕过沙箱）**：
- 主 MCP stdio 服务采用 **Node.js（`@modelcontextprotocol/sdk` + `zod`）** 启动，内部维护持久化 PowerShell Win32/UIA/WinRT-OCR 工作进程（`win32/cubase_worker.ps1`），自然继承调用方正常权限级别。
- 音频分析（`soundfile`、`scipy`、`pyloudnorm`、`numpy`）、逐采样 PCM24 校验、LUFS/dBTP、A/B 切片和自动化纯数学规划继续复用独立 `uv` 管理的 Python CLI（`src/cubase_mcp/cli.py`），仅做纯文件计算，不跨进程访问 Cubase 窗口。
- 同步保留薄封装 Python MCP wrapper（`src/cubase_mcp/server.py`），若在 `Low IL` 下运行会显式返回 `UIPI_INTEGRITY_MISMATCH` 并提示改用 Node.js 入口，绝不自动提权。

---

## 2. 候选控制后端实测对比

| 后端 | 本机实测状态 | 读写能力与限制 | 结论 |
| --- | --- | --- | --- |
| **MIDI Remote API v1 + `loopMIDI`（方案 2）** (`midiremote_api_v1.d.ts`, `CubaseMCP_Bridge.js`) | ✅ **实机已打通（Cubase LE 16.0.10）**！安装 `loopMIDI 1.0.16.27` 并建立双虚拟端口 `CubaseMCP_To_Cubase` / `CubaseMCP_From_Cubase`，`makeDirectAccess(mMixConsole / mTransport)` 与 `mPluginManager.trySetSlotPlugin` 均原生活跃。**即使 Cubase 最小化到任务栏 (`IsIconic=true`) 仍 <1s 响应，零焦点抢占、零鼠标移动！**（注意驱动脚本必须保持 100% 纯 ASCII，中文字符串需写为 `\uXXXX`） | 静默支持：`transport_state` 实时状态、`tracks_list`、`track_set`（音量/声像/静音/独奏/R/W）、`channel_eq_get/set`、`fx_list/add/set/bypass`。仍无自动化 `<RealPoint>` CRUD、音频导入与缩混导出 API。 | **核心静默混音与状态后端**（未连接时自动回退 Win32/OCR/DAWproject）。 |
| **Key Commands XML** (`Key Commands.xml`) | 共解析 44 个分类（含 `Transport`、`File`、`Zoom`、`Project`、`Automation`、`Channel Settings` 等，注意 XML 含 `&sup2;` 等未声明 HTML 实体需预处理）。 | 适合辅助动作（如 `Ctrl+S`, `Ctrl+P`, `Shift+F`, `P`），无法直接提供读回与复杂参数输入。 | 仅作为辅助快捷键参考。 |
| **Windows UI Automation (UIA)** | 实测 `Cubase LE 工程 - Hoshi_Native_probe` 主窗口 `uia_count=2`、`children=1`。 | Cubase 主界面、通道设置、素材池大量使用自绘视图（`SteinbergWindowClass` / `SteinbergPluginWrapper`），UIA 无法枚举轨名、旋钮、插件槽位与自动化点。仅适用于原生系统文件对话框。 | 仅辅助原生打开/保存对话框。 |
| **Win32 菜单 (`GetMenu` / `WM_COMMAND`)** | 主工程窗口实时枚举出 **552 个中文菜单项**；`Hub` 枚举出 309 项。支持动态按路径文本与可用状态匹配，不抢焦点直接触发。 | 已验证：`文件/保存`(173)、`文件/导入/音频文件`(180)、`文件/导出/音频缩混`(192)、`工程/工程设置`(347)、`媒体/打开素材池窗口`(536)、`工程/显示所有使用的自动化`(324)、`运行控制/运行控制命令/交换时间格式`(586)、`窗口/关闭全部插件窗口`(690) 等。 | **核心后端**（打开对话框、保存、导入、导出、切换时间格式、显示自动化）。 |
| **Win32 `PrintWindow(..., 2)` + WinRT OCR** | `PrintWindow` flag=2 在主窗口、Hub、安全启动模式、副本工作目录确认框、通道设置、素材池、设置、导出音频缩混窗口均成功且清晰。系统内置 WinRT OCR 支持 `zh-Hans-CN`、`en-US`、`ja`。 | 可读取自绘文字与标签；中文细小字偶有形近误识（例如字间插空格），需先做空白归一化，并优先结合原生 `Edit` 读回与 `DAWproject` XML。 | **核心视觉定位与读回辅助**。 |
| **VST3 插件独立窗口 (`RoomWorks SE`)** | `PrintWindow` 对 GPU/Direct2D 渲染的子视图返回黑图；使用严格 `WindowFromPoint` 中心+四角 PID 校验后的 `screenshot_screen_window` 捕获清晰（`315x431`），且 6 个数值框均可双击弹出 `Edit` 读回。 | 遮挡时拒绝截图（绝不捕获其他应用窗口）。 | 已验证 `6/6` 参数精确 `Edit` 读写。 |
| **官方开放格式 `DAWproject` XML 只读导出** (`文件/导出/DAWproject`, menu `195`) | 本机 Cubase LE 16 原生支持导出 `.dawproject`（ZIP 内含 `project.xml`）。实测无损导出全部 6 轨、`Volume`/`Pan`/`Mute`、Clip 起点/时长/采样率/`external=false`、EQ 1–4 段（含 `Enabled`）、`Standard Compressor`（含 `AutoMakeup=false`）、`RoomWorks SE`（含 `Enabled`）及 **全部音量自动化 `<RealPoint>`（15 位小数秒 + 精确 linear 增益）**。 | 仅用于**只读精确读回与写后校验**（绝不逆向写 `.cpr`，所有参数修改仍通过 Cubase 原生 UI 完成）。 | **核心精确读回后端**（零像素/缩放/DPI/BPM 误差）。 |
| **双击生成的原生 `Edit` 控件 (`WM_GETTEXT` / `WM_SETTEXT`)** | 实测采用原子 `edit_field`（同一 `With-InteractiveGuard` 作用域内双击 -> 等待 `Edit` -> `WM_GETTEXT` -> 写入 + Enter -> 再读回 -> `Esc`），精确命中 **`Standard Compressor` 8/8、`Channel EQ` 12/12、`RoomWorks SE` 6/6、推子 1/1、信息行时间 `0:00:43.609` 与值 `0.38`**。 | 控件关闭即销毁；焦点提前切离会丢失临时 `Edit` 文本，故必须原子执行。 | **核心高精度参数读写手段**。 |

---

## 3. Cubase LE 16 相对 Pro / AI 的已知限制

- 无 Control Room（控制室）、VCA 轨、复杂发送/编组矩阵。
- 通道设置（Channel Settings）提供 4 个插入槽位（Insert）和基础 Channel Strip（`Compressor`、`EQ` 4 段：`4 HI / 3 HMF / 2 LMF / 1 LO`）。
- 轨道数量受 LE 版本授权上限约束（6 轨混音测试远低于上限）。

---

## 4. 第一版工具读写支持矩阵

| 能力域 | 读取 / 读回方式 | 写入方式 | 验证状态级别 |
| --- | --- | --- | --- |
| 进程、版本、弹窗、权限 | Toolhelp/Get-Process + Integrity Level + 窗口枚举 | — | `verified` |
| 工程副本与工作目录确认 | 原生 `文件/另存为` `#32770` 地址栏完整路径 + `rstrtmgr.dll` 内核 `Audio/` 句柄锁定 + 斜体去斜高对比 Pool OCR + 非空 `DAWproject` XML；空白工程走独立 `blank_project_empty` 合法路径 | 复制 `.cpr` + `Audio/`（全量独立副本），确认弹窗点 **`新建 (1)`** | `verified`（区分 `path_truncated` / `ocr_failed` / `external_references_present` / `empty_clips` / `evidence_conflict`） |
| 异步缩混导出与实时取消 | `job_status` / `job_cancel` 移出长队列即时响应；区分 `cancel_requested` / `cancelled_confirmed` / `wait_stopped_cubase_unconfirmed` 并诚实报告 `residual_file` | `mixdown_export(wait=false)` 立即返 `job_id`，后台持跨进程锁导出 | `verified` |
| 菜单命令（保存/导入/导出/素材池/工程设置） | `GetMenuStringW` / `GetMenuState` | `WM_COMMAND` | `verified` |
| 通道推子 / 静音 / 独奏 / 声像 / R/W | **MIDI Remote DirectAccess 静默精确读回**（回退：推子 `Edit WM_GETTEXT`） | **MIDI Remote 静默写入**（回退：双击 `Edit` + Enter） | `verified`（最小化全静音 `fg_same=true`） |
| 通道均衡器 (Channel EQ 1–4 段) | **MIDI Remote DirectAccess 静默精确读回**（回退：双击 `Edit`） | **MIDI Remote 静默写入**（回退：双击 `Edit` + Enter） | `verified`（最小化全静音） |
| `Standard Compressor` (Channel Strip) | **MIDI Remote DirectAccess 静默精确读回**（回退：`DAWproject` + `Edit`） | **MIDI Remote 静默写入**（含 `fx_add`/`fx_bypass`） | `verified`（最小化全静音） |
| `RoomWorks SE` (Insert 槽) | **MIDI Remote DirectAccess 静默精确读回**（回退：`DAWproject` + `Edit`） | **MIDI Remote 静默写入**（含 `fx_add`/`fx_bypass`） | `verified`（最小化全静音） |
| 音量自动化 (Volume Automation) | **`DAWproject` XML 精确导出全部 `<RealPoint>`**（零像素/缩放/DPI 误差）；无法可靠读回时拒绝覆盖 | 信息行时间（秒）/值（dB）输入与写点，默认关闭 `W`，禁止播放中录入 | 读回 `verified`；写入在 Phase 2 实测闭环 |
| 导出音频缩混 & 音频校验 | 进度窗监控 + 文件稳定性 + `soundfile`/`pyloudnorm`/PCM24 逐采样校验 | `文件/导出/音频缩混` 设置通道、名称、路径、44.1 kHz / 24 bit | `verified` |

---

## 5. 官方参考资料

- Steinberg MIDI Remote API（随本机 Cubase 16 安装）：`C:\Users\www\Documents\Steinberg\Cubase\MIDI Remote\Driver Scripts\.api\v1\midiremote_api_v1.d.ts`
- Steinberg Cubase 版本功能对比（LE vs Elements / Artist / Pro）：https://www.steinberg.net/cubase/compare-editions/
- Steinberg MIDI Remote 官方文档：https://steinberg.help/
- Model Context Protocol 官方文档（stdio 传输与 SDK）：https://modelcontextprotocol.io/
- `@modelcontextprotocol/sdk` 与 Python `mcp==2.4.0` 官方 SDK 规范。
