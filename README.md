# Cubase LE 16 本地 MCP 控制服务 (`cubase-mcp`)

面向 Windows 本机中文 **Cubase LE 16**（实测 `16.0.10.208`）的本地 stdio MCP 服务。
设计目标：让 Gemini / Codex 通过**纯音乐语义工具**在 Cubase 内安全、可验证、可恢复地执行混音指令，结束后用户仍可直接打开 `.cpr` 手动精调每个参数。

## 架构概览

由于本机 `python.exe` 运行在 `Low Mandatory Level (S-1-16-4096)`，而 `Cubase 16.exe`、`powershell.exe`、`G:\node.exe` 运行在 `High Mandatory Level (S-1-16-12288)`，Windows UIPI 会阻止跨级 `PrintWindow`/`PostMessage`。为遵守**不自动提权、不绕过权限边界**的原则，第一版采用混合架构：

- **MCP stdio 主服务 (`mcp-server/`)**：Node.js (`@modelcontextprotocol/sdk` + `zod`)，从调用方继承正常桌面权限级别。
- **官方 MIDI Remote DirectAccess 静默后台后端（方案 2，`midi-remote/` + `win32/midi_worker.ps1` + `mcp-server/src/midi_bridge.mjs`）**：通过 `loopMIDI` 双虚拟环回端口（`CubaseMCP_To_Cubase` / `CubaseMCP_From_Cubase`）与 Steinberg 官方 `midiremote_api_v1` `MR_HostObjectDirectAccess` 进行分片 SysEx JSON RPC 通信。在 **Cubase LE 16 最小化到任务栏** 或后台失焦状态下，即可 **100% 静默（零焦点抢占、零鼠标移动）** 执行实时走带状态读取、`tracks_list`、`track_set`（音量/声像/静音/独奏/R/W）、`channel_eq_get/set`、`fx_list/add/set/bypass`；未连接时自动无损回退到 Win32/OCR/DAWproject 路径。
- **Win32/UIA/WinRT-OCR 工作进程 (`win32/cubase_worker.ps1`)**：持久化 PowerShell 子进程，负责工程打开/保存/重开、音频导入、导出音频缩混、自动化点位写入及回退模式下的控件读写。
- **官方开放格式精确读回 (`src/cubase_mcp/domain/dawproject.py`)**：通过 Cubase 原生 `文件/导出/DAWproject` 读取双精度轨道、音量、静音、声像、Clip、EQ 4 段（含启用状态）、`Standard Compressor`、`RoomWorks SE` 与全部音量自动化 `<RealPoint>`，零像素/缩放/DPI 误差，不逆向 `.cpr`。
- **音频验证与自动化数学 CLI (`src/cubase_mcp/cli.py`)**：独立 `uv` 管理的 Python 环境（`numpy`、`scipy`、`soundfile`、`pyloudnorm`、`pydantic`、`pytest`），负责逐采样 PCM24 求和核对、4x 过采样真峰值 (`dBTP`)、LUFS、互相关延迟检测、等响 A/B 对比生成与自动化曲线插值规划。

## 方案 2：启用后台静默 MIDI Remote（可选推荐）

1. 安装并运行 `loopMIDI`（`winget install TobiasErichsen.loopMIDI`），创建以下两个虚拟环回端口：
   - `CubaseMCP_To_Cubase`
   - `CubaseMCP_From_Cubase`
2. 将 [midi-remote/CubaseMCP_Bridge.js](midi-remote/CubaseMCP_Bridge.js)（必须保持 100% 纯 ASCII）复制到：
   `%USERPROFILE%\Documents\Steinberg\Cubase\MIDI Remote\Driver Scripts\Local\CubaseMCP\Bridge\CubaseMCP_Bridge.js`
3. 启动 Cubase LE 16 后自动识别端口并激活 `MR_HostObjectDirectAccess`；运行以下脚本可实机验证最小化静默调用：
   ```powershell
   & "G:\node.exe" scripts\test_midi_remote_silent.mjs
   ```

## 安全边界

- **禁止**写入只读源工程目录（`protectedPaths` 硬拦截）。
- **禁止**暴露任意命令行执行、任意 Win32 消息或全桌面键鼠工具。
- **禁止**逆向写 `.cpr`、注入进程、修改二进制、绕过授权或开放未认证网络端口。
- 每次写操作前自动备份 `.cpr` + `Audio/` 快照，校验 `revision` 与 `operation_id` 幂等，并返回 `before` / `requested` / `observed` / `verified` / `status`。

## 安装与测试

```powershell
# 1. Python 依赖（uv.lock 锁定）
Set-Location G:\work\cubase-mcp
uv sync --python 3.13 --extra dev

# 2. Node.js MCP 服务依赖（package-lock.json 锁定）
Set-Location G:\work\cubase-mcp\mcp-server
& "G:\npm.ps1" install

# 3. 无人值守单元测试
Set-Location G:\work\cubase-mcp
uv run pytest -v
& "G:\node.exe" --test mcp-server\test\server.test.mjs

# 4. 实机 MCP 烟雾测试（从任意工作目录启动）
& "G:\node.exe" scripts\test_mcp_smoke.mjs
```

## 文档索引

- 实机能力探测与权限报告：[docs/capabilities.md](docs/capabilities.md)
- Gemini / Codex 客户端配置：[docs/client-configs.md](docs/client-configs.md)
- 工具 JSON Schema：[docs/tools-schema.json](docs/tools-schema.json)
- 真机验收报告：[docs/acceptance-report.md](docs/acceptance-report.md)
