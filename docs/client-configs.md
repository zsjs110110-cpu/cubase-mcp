# MCP 客户端接入配置（`docs/client-configs.md`）

`cubase-le16-mcp` 是基于 **Node.js stdio + PowerShell Win32/UIA/WinRT-OCR + Python 音频/数学 CLI** 的本地 MCP 服务。
所有路径均为绝对路径，允许从**任意工作目录**启动。标准输出仅传输 MCP JSON-RPC，所有诊断日志写入 `stderr` 及 `G:\work\cubase-mcp\logs\server.log`。

> [!IMPORTANT]
> 请勿以管理员提权运行客户端，确保 MCP 客户端、`G:\node.exe`、PowerShell 与 Cubase LE 16 运行在同一正常桌面会话的相同 Windows Integrity Level 下。

---

## 1. Gemini CLI / Gemini MCP 客户端配置（`mcpServers` JSON）

```json
{
  "mcpServers": {
    "cubase-le16": {
      "command": "G:\\node.exe",
      "args": [
        "G:\\work\\cubase-mcp\\mcp-server\\src\\index.mjs"
      ],
      "env": {
        "CUBASE_EXE": "C:\\Program Files\\Steinberg\\Cubase 16\\Cubase 16.exe"
      }
    }
  }
}
```

## 2. Codex MCP 配置（`~/.codex/config.toml`）

```toml
[mcp_servers.cubase-le16]
command = "G:\\node.exe"
args = ["G:\\work\\cubase-mcp\\mcp-server\\src\\index.mjs"]

[mcp_servers.cubase-le16.env]
CUBASE_EXE = "C:\\Program Files\\Steinberg\\Cubase 16\\Cubase 16.exe"
```

## 3. 手动启动与自检

```powershell
# 从任意工作目录运行烟雾测试（仅只读探测与源文件哈希核对）
& "G:\node.exe" "G:\work\cubase-mcp\scripts\test_mcp_smoke.mjs"

# 运行 Python 与 Node.js 无人值守单元测试
Set-Location "G:\work\cubase-mcp"
uv run pytest -v
& "G:\node.exe" --test "G:\work\cubase-mcp\mcp-server\test\server.test.mjs"
```

## 4. Python 辅助服务说明

项目同时保留了基于 `mcp==2.4.0` 的 Python `MCPServer` 薄封装（`G:\work\cubase-mcp\src\cubase_mcp\server.py`）。
若本机 `python.exe` 以 `Low` 完整性级别启动（高于它的 Cubase 会触发 Windows UIPI `ERROR_ACCESS_DENIED=5`），该入口会显式返回 `UIPI_INTEGRITY_MISMATCH` 并提示改用上述 Node.js 主入口；不建议强行提权。
