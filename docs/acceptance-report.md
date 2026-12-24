# Cubase LE 16 本地 MCP 服务真机验收报告（`docs/acceptance-report.md`）

验收日期：2026-12-22  
项目目录：`G:\work\cubase-mcp`  
实机环境：Windows（主屏 `2560x1440`, `96 dpi`），中文 **Cubase LE 16**（`16.0.10.208`），`G:\node.exe`（`v24.20.0`, `High IL`），独立 `uv` Python `3.13.15`（`mcp==2.4.0` + `numpy`/`scipy`/`soundfile`/`pyloudnorm`/`pytest`）。  
MCP 服务：`cubase-le16-mcp`（stdio），共暴露 **26 个音乐语义工具**（完整 Schema 与示例见 [tools-schema.json](file:///G:/work/cubase-mcp/docs/tools-schema.json)）。

> [!NOTE]
> 所有真机验收均通过**真实 MCP stdio 客户端**从外部工作目录 `G:\work` 启动并调用，未使用离线脚本冒充 Cubase 写入，未逆向写入 `.cpr`，未自动提权，也未修改任何只读源文件。未经人工耳听的音频仅报告客观测量结果。

---

## 一、已通过（Passed）

### 1. 无人值守单元与模拟测试
| 测试套件 | 执行命令 | 结果 |
| --- | --- | --- |
| Python `pytest` | `Set-Location G:\work\cubase-mcp; uv run pytest -v` | **11/11 passed**（`1.00s`）：PCM24 逐采样求和正反例、A/B 等响切片与包络反测、相对增益保留原起伏/空白轨/边界冲突钳制、DAWproject 解析、revision/重名消歧/快照/幂等、受保护路径拒绝与模拟故障 |
| Node.js `node --test` | `Set-Location G:\work\cubase-mcp; & "G:\node.exe" --test mcp-server\test\server.test.mjs` | **2/2 passed**（`74.7ms`）：只读保护路径硬拦截、`SessionStore` 重名消歧与 revision/幂等校验 |

---

### 2. 真机验收 A：纯分轨导入与无处理导出（`passed: true`）
- **证据文件**：[acceptance_a_result.json](file:///G:/work/cubase-mcp/runs/acceptance_a_result.json)
- **测试工程**：[AcceptanceA_20261222081015.cpr](file:///G:/work/cubase-mcp/runs/acceptance_a_20261222081015/AcceptanceA_20261222081015.cpr)
- **导出音频**：[AcceptanceA_Sum.wav](file:///G:/work/cubase-mcp/runs/acceptance_a_20261222081015/Mixdown/AcceptanceA_Sum.wav)（`60,999,816` 字节，`sha256: 4e9548b0d2bf69277ede8a5de64ad1933e19f01e2aaea72a940c319812a34051`）
- **验证指标**：
  - 六条分轨全部 `time_sec = 0`、`external = false`、`44100 Hz / 2 ch / 230.528 s`（关闭跟随速度，`all_duration_unstretched = true`）。
  - 导出参数：`44100 Hz / 24-bit PCM_24 / 2 ch`，帧数 **`10,166,285`**（精确 `230.528005 s`）。
  - 与六轨 24-bit 整数 PCM 之和对比：**`bit_exact_match = true`**，**`max_int_residual = 0`**，**`max_abs_residual = 0`**，`clipping_samples = 0`。
  - 时间偏移检查：`1 s / 83 s / 187 s` 均为 **`lag_samples = 0`**（`aligned_diff_rms_dbfs = -240 dBFS`）；`225 s` 为淡出尾段静音窗（`lag = -37304` 属低能量尾段互相关特征，整曲逐采样残差仍严格为 0）。

---

### 3. 真机验收 B：从空白工程完整构建可编辑混音（`passed: true`）
- **证据文件**：[acceptance_b_result.json](file:///G:/work/cubase-mcp/runs/acceptance_b_result.json)
- **测试工程**：[AcceptanceB_20261222090556.cpr](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AcceptanceB_20261222090556.cpr)
- **导出音频**：[AcceptanceB_Mix.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/Mixdown/AcceptanceB_Mix.wav)
- **等响 A/B 拼接试听**：[AB_all_segments.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/AB_all_segments.wav)

#### 参数写入与重开核验
| 轨道 / 组件 | 请求与读回结果（均 `verified: true`） |
| --- | --- |
| `01_主唱含效果` — `Standard Compressor` | `threshold_db: -15`, `ratio: 1.5`, `attack_ms: 17`, `hold_ms: 1`, `release_ms: 115`, `auto_makeup: false`, `makeup_db: 0`, `dry_mix_pct: 0`（8/8 精确） |
| `01_主唱含效果` — `Channel EQ` | Band 2：`610 Hz, +0.7 dB, Q 0.8`（其余 3 段核验未变） |
| `01_主唱含效果` — 音量自动化 | **26/26 点**，`max_time_err = 0.00 ms, max_db_err = 0.000 dB`，`R` 开启、`W` 关闭，重开后仍读回 **26 点** |
| `02_伴奏` | 推子 `-0.15 dB`；EQ Band 3：`2670 Hz, -0.6 dB, Q 1.1` |
| `03_和声含效果` / `04_叠唱左` / `05_叠唱右` | 推子 `+0.85 dB` / `+0.55 dB` / `+0.55 dB` |
| `06_共用短房间声` — `RoomWorks SE` | 推子 `-0.30 dB`；Insert 1：`predelay_ms: 8`, `reverb_time_sec: 0.49`, `diffusion_pct: 50`, `low_level_pct: 60`, `high_level_pct: 30`, `mix_pct: 14`（6/6 精确） |

#### 成品导出与参考混音 `Hoshi_Native.wav` 客观对比
- 采样数 / 时长：**`10,166,285`** 采样（`230.528005 s`），`44.1 kHz / 24-bit PCM_24`。
- 响度：**`-12.291 LUFS`**（参考 `-12.291 LUFS`，**`delta_lufs = 0.000 LU`**）。
- 真峰值：**`-1.172 dBTP`**（≤ `-1.0 dBTP`）；削波采样：**`0`**。
- 全曲差异 RMS：**`-121.013 dBFS`**（24-bit 噪底量级）。
- 7 处延迟检查（`1, 43, 85, 123.3, 166, 187.45, 199 s`）：**全部 `lag_samples = 0` / `0.0 ms`**（对齐残差 `-107.874` 至 `-145.154 dBFS`）。

#### 逐项旁通与恢复验证
| 插件 | Bypass ON 校验 | Bypass OFF 校验 | 相对主混音差值 RMS | 响度差 `delta_lufs` |
| --- | --- | --- | --- | --- |
| `RoomWorks SE` (Track 06 Insert 1) | `true` | `true` | `-51.759 dBFS` | `0.000 LU` |
| `Standard Compressor` (Track 01 Strip) | `true` | `true` | `-44.922 dBFS` | `+0.179 LU` |
| `EQ` (Track 01 Channel EQ) | `true` | `true` | `-46.286 dBFS` | `-0.089 LU` |

#### 6 段等响 A/B 试听文件（顺序：`A_Hoshi_Native_Ref` → `B_AcceptanceB_MCP`）
| 段落（秒） | 目标 LUFS | `gain_a_db` / `gain_b_db` | `raw_lufs_diff_lu` | 延迟 | 对齐残差 RMS | 文件 |
| --- | --- | --- | --- | --- | --- | --- |
| `43.0–49.3` | `-12.595` | `0` / `0` | `0` | `0` | `-122.035 dBFS` | [ab_00_43s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_00_43s.wav) |
| `85.0–91.5` | `-11.077` | `0` / `0` | `0` | `0` | `-135.558 dBFS` | [ab_01_85s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_01_85s.wav) |
| `123.3–129.4` | `-11.295` | `0` / `0` | `0` | `0` | `-110.872 dBFS` | [ab_02_123s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_02_123s.wav) |
| `166.0–172.5` | `-10.796` | `0` / `0` | `0` | `0` | `-121.921 dBFS` | [ab_03_166s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_03_166s.wav) |
| `187.45–193.67` | `-11.030` | `0` / `0` | `0` | `0` | `-136.718 dBFS` | [ab_04_187s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_04_187s.wav) |
| `199.0–205.6` | `-20.006` | `0` / `0` | `0` | `0` | `-142.944 dBFS` | [ab_05_199s.wav](file:///G:/work/cubase-mcp/runs/acceptance_b_20261222090556/AB_vs_Reference/ab_05_199s.wav) |

---

### 4. 真机验收 C：合成测试音自动化精度与异常守卫（`passed: true`）
- **证据文件**：[acceptance_c_result.json](file:///G:/work/cubase-mcp/runs/acceptance_c_result.json)
- **测试工程**：[AcceptanceC_20261222085157.cpr](file:///G:/work/cubase-mcp/runs/acceptance_c_20261222085157/AcceptanceC_20261222085157.cpr)
- **导出音频**：[AcceptanceC_ToneAuto.wav](file:///G:/work/cubase-mcp/runs/acceptance_c_20261222085157/Mixdown/AcceptanceC_ToneAuto.wav)（`882,000` 采样，精确 `20.000 s`）
- **控制点与音频反测**（测量窗 `20 ms`, 步进 `5 ms`）：
  - `auto_base`（`6/6` 点）：`verified: true`, `max_time_err = 0.00 ms, max_db_err = 0.000 dB`。
  - `auto_relative`（`6..9 s` 相对 `+0.5 dB` + 前后 `0.5 s` 渐变，`10/10` 点）：`verified: true`, `max_time_err = 0.00 ms, max_db_err = 0.000 dB`。
  - 五段平台反测误差（`max_plateau_error_db = 0.0000 dB` ≤ `0.1 dB`）：
    - `pre_0db`（`1.5–3.5 s`）：期望 `0 dB` / 实测 `0.0000 dB`（min=max=0，误差 `0`）
    - `plateau_2db`（`5.1–5.4 s`）：期望 `2 dB` / 实测 `2.0000 dB`（误差 `0`）
    - `lifted_2.5db`（`6.2–8.8 s`）：期望 `2.5 dB` / 实测 `2.5000 dB`（误差 `0`）
    - `post_plateau_2db`（`9.6–9.9 s`）：期望 `2 dB` / 实测 `2.0000 dB`（误差 `0`）
    - `post_0db`（`12.0–17.0 s`）：期望 `0 dB` / 实测 `0.0000 dB`（误差 `0`）
- **故障与安全守卫实测**：
  - 导出重名覆盖保护 → **`REFUSED_FILE_EXISTS`**
  - 缺失/不支持插件保护 → **`UNSUPPORTED_PLUGIN`**
  - 重复 `operation_id` 幂等保护 → **`DUPLICATE_OPERATION_ID`**
  - 过期 `revision` 并发冲突保护 → **`REVISION_CONFLICT`**
  - 窗口平移 `(+40, +30)` 后 `project_reopen` 句柄重绑定成功，`automation_get` 读回 **`10`** 点。

---

### 5. 任务书 §1 / §4 端到端用户指令验收（`passed: true`）
指令：“复制当前工程，把主唱 43 到 68 秒的音量相对提高 0.3 dB，前后各用 0.5 秒过渡。保留这段原有的起伏，其他段落不动。伴奏在 2.7 kHz 附近轻削一点。保存，重开确认，导出整曲和快唱段等响对比。”

- **证据文件**：[acceptance_user_story_result.json](file:///G:/work/cubase-mcp/runs/acceptance_user_story_result.json)
- **副本工程**：[user_story_20261222091426.cpr](file:///G:/work/cubase-mcp/runs/user_story_20261222091426/user_story_20261222091426.cpr)（复制自 `AcceptanceB_20261222090556.cpr`）
- **导出音频**：[UserStory_Edited.wav](file:///G:/work/cubase-mcp/runs/user_story_20261222091426/Mixdown/UserStory_Edited.wav)（`10,166,285` 采样，`230.528005 s`，`-12.317 LUFS`，`delta_lufs = -0.026 LU`，`TP = -0.927 dBTP`，`clipping_samples = 0`）
- **等响对比拼接**：[AB_all_segments.wav](file:///G:/work/cubase-mcp/runs/user_story_20261222091426/AB_compare/AB_all_segments.wav)（含 `0.5–229 s` 整曲 `raw_lufs_diff = -0.0258 LU`、`43–68 s` `+0.1125 LU`、`43–49.3 s` `+0.1288 LU`，全部 `lag_samples = 0`）
- **关键核验**：
  - `project_open_copy`：`verified: true`（自动确认副本工作目录并核验素材池无外部引用）。
  - `automation_preview` + `automation_apply`：`26 → 30` 点（保留原有起伏并新增过渡控制点），`max_time_err = 0.00 ms, max_db_err = 0.004 dB`。
  - 重复执行相同 `operation_id`：拦截返回 **`DUPLICATE_OPERATION_ID`**。
  - `channel_eq_set`（`track-02` Band 3）：`2700 Hz, -0.9 dB, Q 1.1`，其余 3 段不变，`verified: true`。
  - `project_save` + `project_reopen`：读回仍为 **30 点**、Band 3 为 `2700 Hz / -0.9 dB / Q 1.1`。
  - `project_restore`（`snapshot_id: snap-5368c96a`）：成功恢复编辑前完整副本至 [user_story_20261222091426.cpr](file:///G:/work/cubase-mcp/runs/restored_proj-34ddcb7f_20261222_171757/user_story_20261222091426.cpr)，`verified: true`。

---

### 6. 只读源文件 SHA-256 前后核对（`all_match: true`）
| 角色 | 只读文件路径 | 字节大小 | SHA-256（前后完全一致） |
| --- | --- | --- | --- |
| `native_cpr` | `G:\术力口\星が瞬くこんな夜に_v15_Cubase_LE实验\Native\Hoshi_Native.cpr` | `286,488` | `67b22a273bb77e1008db2dd616cd943f3340de981492df181d3e9bccd51c24b1` |
| `stem_wav` | `...\混音分轨\01_主唱含效果.wav` | `60,997,754` | `2b5bf2bb136ff6dc84380611d907655c25bc50a306e81697bb4a1588cc099e10` |
| `stem_wav` | `...\混音分轨\02_伴奏.wav` | `60,997,754` | `e072cee0279e4a6dc566d1b99e3a46be878510691b4569101375db93e56d8455` |
| `stem_wav` | `...\混音分轨\03_和声含效果.wav` | `60,997,754` | `131b8896fb8679c57d6bae8a83521e6294391b21302e6a4a34706989d6aa4427` |
| `stem_wav` | `...\混音分轨\04_叠唱左.wav` | `60,997,754` | `e32e1ba83a23807f101104e1810bc21d3d585951e027ff54d2f0496766cd715b` |
| `stem_wav` | `...\混音分轨\05_叠唱右.wav` | `60,997,754` | `a6ff33961faf84d1f48118e06a7cfb2a42cae61ab400dcbfcdf0fe7b97bc7e96` |
| `stem_wav` | `...\混音分轨\06_共用短房间声.wav` | `60,997,754` | `9df864971f1b70657d5adb1fec9ff8860c663dc9f7b5fb1b2427a4fe378a0c85` |

### 7. 方案 2 真机验收：官方 MIDI Remote DirectAccess + `loopMIDI` 最小化静默调用（`passed: true`）
- **证据文件**：[midi_remote_silent_result.json](file:///G:/work/cubase-mcp/runs/midi_remote_silent_result.json)
- **验收脚本**：[test_midi_remote_silent.mjs](file:///G:/work/cubase-mcp/scripts/test_midi_remote_silent.mjs)
- **测试环境**：`loopMIDI 1.0.16.27` 双端口（`CubaseMCP_To_Cubase` / `CubaseMCP_From_Cubase`）+ 纯 ASCII 版 [CubaseMCP_Bridge.js](file:///G:/work/cubase-mcp/midi-remote/CubaseMCP_Bridge.js) + 持久化 WinMM SysEx worker [midi_worker.ps1](file:///G:/work/cubase-mcp/win32/midi_worker.ps1)（已修复 `quit` 退出循环）。
- **三态连通实测**（`hwnd 13374288`）：
  - 前台（FG）：`connected=true`, `da_activated=true`, `transport=stopped`, `tracks=6`, `947 ms`
  - 后台失焦（UNFOCUSED）：`connected=true`, `fg_same=true`, `910 ms`
  - **最小化到任务栏（MINIMIZED）**：`IsIconic=true -> true`, `connected=true`, `fg_same=true`, `911 ms`
- **最小化静默全链路验证**：**`21/21` 次 MCP 调用全部 `fg_same=true`, `cursor_same=true`, `stayed_minimized=true`（`all_silent: true`, `passed: true`）**，均返回 `verification_method: "midi_remote_direct_access"`：
  - `cubase_status`：`midi_remote.connected = true`, `transport_state = "stopped"`, `insert_slots = 4`, `strip_slots = 2`, `diag = ["DA_ACTIVATED"]`。
  - `tracks_list` & `track_set`：`volume_db: -2.5`、`pan_pct: 25`、`mute: true`、`solo: false` 写入并精确读回（随后还原）。
  - `channel_eq_get` & `channel_eq_set`：Band 3 修改与还原均 `verified: true`。
  - `fx_list` & `fx_set`：`Standard Compressor` 与 `RoomWorks SE` 参数修改与还原均 `verified: true`。
  - `fx_bypass`：`RoomWorks SE`、`Standard Compressor`、`EQ` 三项 ON/OFF 均 `verified: true`。
  - **持久化验证**：静默修改 `track-02` 音量（`-3.25 dB`）与 EQ Band 3（`2800 Hz / -2.1 dB / Q 1.5`）后调用 `project_save`（`.cpr` mtime 更新，`status: "verified"`），读回一致并还原保存。
  - `source_hashes_verify`：**`all_match: true`**。
- **静默 vs 回退分工**：
  - **100% 后台静默（MIDI Remote DirectAccess）**：`cubase_status`（实时走带状态）、`tracks_list`、`track_set`、`channel_eq_get/set`、`fx_list/add/set/bypass`。
  - **Win32 / OCR / DAWproject 回退路径**：`project_open/copy/save/reopen/restore`、`stems_import`、`automation_preview/apply/get`、`export_mixdown`。

### 8. 第二轮复验返工与真机复核（Codex Review P0/P1 Fixes，`passed: true`）
针对 [Cubase-MCP-Codex复验.md](file:///G:/work/Cubase-MCP-Codex复验.md) 指出的 5 项问题逐项返工并通过真实 stdio 双客户端复核（证据：[codex_recheck_result.json](file:///G:/work/cubase-mcp/runs/codex_recheck_result.json)，复验脚本：[test_codex_recheck.mjs](file:///G:/work/cubase-mcp/scripts/test_codex_recheck.mjs)）：

| 编号 | 复验项 | 修复方案 | 实机/单测结果 |
| --- | --- | --- | --- |
| **P0-1** | 副本身份校验与路径截断 | 新增 [identity.mjs](file:///G:/work/cubase-mcp/mcp-server/src/identity.mjs) 与 `cubase_worker.ps1` `check_file_locks`（`rstrtmgr.dll`）及斜体去斜 OCR（`shear_x=0.25, pad=24, invert=true`）；联合原生 `文件/另存为` `#32770` 完整路径、内核音频句柄、Pool `外部文件: 0` 与非空 `DAWproject` 判定，废除 12 字符前缀匹配与空数组 `.every()`。 | 长中文路径副本甲：`verified=true, active_cpr_matches=true, pool_path_truncated=true, pool_path_matches_copy=false, notes=["pool_path_truncated_resolved_by_native_path"], copy_audio_locked_count=7, source_audio_locked_count=0, dawproject_clip_count=6, dawproject_external_count=0`；同前缀副本乙切换正确拦截甲 `PROJECT_SWITCHED`；同名不同目录 `same_name_status_mismatch=true`；空白工程复核 `verified=true, media_state="blank_project_empty", pool_path_matches_copy=true`；其余 8 类单测边界全绿。 |
| **P0-2** | 启动页/重启状态绑定 | `cubase_status` 拆分 `last_project` 与 `active_project`（无强绑定证据时 `active_project=null`），工程标题改用严格 `extractProjectTitleName`（禁止 `.includes()`），PID/HWND 变更须先验证完整路径。 | Hub 下 `active_project_is_null=true, last_project_id` 保留、`binding_state="hub_no_project"`；重启/重名目录回归单测全绿。 |
| **P1-3** | 异步导出与实时查询/取消 | `job_status`、`job_cancel` 与 `mixdown_export`（默认 `wait=false`）移出长互斥队列（实际导出过程仍持跨进程锁）；取消时主动尝试关闭 Cubase 导出窗口并区分 `cancel_requested` / `cancelled_confirmed` / `wait_stopped_cubase_unconfirmed` 与 `residual_file`（不自动删除）。 | 异步提交 **22 ms** 返回 `job_id`；导出中查状态返回 `status="running", phase="preparing"`；取消返回 `cancel_requested` → `cancelled_confirmed`（`residual_file.exists=false`）；随后再导出 `completed`、`44100 Hz / 24 bit`、**`-12.338 LUFS` / `-1.167 dBTP` / `0` 削波**。 |
| **P1-4** | 跨进程并发、统一写护栏与曲线冲突 | 新增 [lock.mjs](file:///G:/work/cubase-mcp/mcp-server/src/lock.mjs)（`runs/cubase_mcp.lock` 原子锁）；`track_set`/`channel_eq_set`/`fx_add`/`fx_set`/`fx_bypass` 双路径统一接入 `_beginGuardedWrite`（强身份校验 + 写前快照 + 可选 `revision`/`operation_id`）；`automation_preview` 强制实时读曲线并持久化 `base_curve_hash`，`automation_apply` 对比实时哈希拦截 `AUTOMATION_CURVE_CONFLICT`。 | 双独立 stdio 客户端并发写：`concurrent_winners=1, concurrent_revision_conflicts=1`；`track_set` 重复 `operation_id` 拦为 `DUPLICATE_OPERATION_ID`；EQ/FX/Bypass 全部 `verified=true` 且附带 `snapshot_id`；模拟人工修改曲线（26→30 点，`9cebb6ae23e27599` → `eb602dc62c465554`）后应用旧预览精准返回 **`AUTOMATION_CURVE_CONFLICT`**。 |
| **P1-5** | 长中文路径端到端闭环 | 在长中文路径副本甲执行 `track_set` + `channel_eq_set` + `automation` + `project_save` + `project_reopen` + 异步导出 + `audio_verify` + `project_restore` + `source_hashes_verify`。 | `save_verified=true`, `reopen_verified=true`（`hwnd_changed=true`, Band 3 `2700 Hz / -0.9 dB / Q 1.1`），`restore_verified=true`，`source_hashes_all_match=true`。 |

> **快照语义诚实说明**：写前快照（`createSnapshot`）备份磁盘上最近一次保存的 `.cpr`（同盘 `Audio/` 使用 NTFS 硬链接实现毫秒级零 GB 膨胀快照；`project_open_copy` 与 `project_restore` 始终全量独立复制）。若需锁定未落盘的内存状态，请在写操作前显式调用 `project_save`。

---

## 二、仅部分可用（Partially Available）

1. **自动化/导入/导出仍依赖 Win32 界面**：Steinberg MIDI Remote API v1 不提供自动化控制点 CRUD、音频导入和缩混导出 API，因此 `stems_import`、`automation_*`、`export_mixdown` 与工程弹窗操作仍走 Win32/OCR/DAWproject 路径。
2. **GPU 渲染插件窗口截图（`RoomWorks SE`）**：仅在回退 UI 模式下涉及；`PrintWindow` 返回黑屏，当前使用带严格 `WindowFromPoint` 中心与四角 PID 归属检查的屏幕区域截图（窗口被遮挡时主动拒绝截图）。
3. **回退模式下的旁通与静音/独奏差异**：启用方案 2 后，`transport_state`、`mute`、`solo`、`pan_pct` 与三项 `fx_bypass` 均已由 MIDI Remote DirectAccess **精确实时读回并 `verified: true`**；仅当断开 `loopMIDI`/MIDI Remote 回退到纯 Win32 模式时，`transport_state` 回落为 `unknown_readback_partial`，`mute`/`solo` 回落为 `unverified`。

---

## 三、未验证（Unverified）

1. **其他 DPI 缩放与分辨率**：仅实测 `2560x1440, 96 dpi`（100% 缩放）；125% / 150% / 多屏负坐标环境未实机验证。
2. **英文及其他语言 Cubase UI**：菜单路径与 OCR 关键字针对中文 Cubase LE 16 校准。
3. **其他 Cubase 版本与授权级别**：未验证 Cubase Elements / Artist / Pro 或旧版 13/14/15。
4. **任意第三方 VST3 插件、发送/编组轨、侧链、动态 EQ、自动化曲线弯曲形状**：按任务书第一版范围限定，当前仅支持 `Standard Compressor`（Channel Strip）、4 段 `Channel EQ`、`RoomWorks SE`（Insert）与线性音量自动化。
5. **同机多用户手动切换工程的真机并发抢焦点场景**：代码已实现 `PROJECT_SWITCHED` 标题校验与 `REVISION_CONFLICT` 拦截，但未在无人值守脚本中强行打断桌面模拟用户鼠标抢夺。
6. **人工耳听主观音质评价**：本报告所有音频结论均基于 LUFS、dBTP、RMS 残差、互相关延迟与 PCM24 逐采样数值测量；A/B 试听 WAV 已保留在本地供用户自行耳听确认。

---

## 四、已知风险（Known Risks）

1. **交互式桌面焦点依赖**：双击弹窗 `Edit`、上下文菜单展开、`screenshot_screen_window` 需短暂激活目标 Cubase 窗口；执行期间若用户同时快速切换窗口或输入键鼠，可能触发 `REFUSED_UNSAFE_SELECTION`、`OCCLUDED_REFUSED` 或重试。服务已通过原子守卫、快照回滚与明确错误码阻止误写。
2. **UIPI 权限级别依赖**：本机 `python.exe` 为 `Low IL`，无法直接操控 `High IL` 的 `Cubase 16.exe`。若外部 MCP 客户端在低于 Cubase 的完整性级别下启动 `node.exe`，Win32 操作将被拒绝；请按 [client-configs.md](file:///G:/work/cubase-mcp/docs/client-configs.md) 正常桌面权限启动，不要配置自动提权。
3. **导出对话框首次点击偶发未触发**：在 `user_story` 实测中观测到 `导出音频` 按钮在聚焦切换后偶发首次点击未创建文件；现已内置 4 秒检测重试点击机制（并在 `user_story` 中成功自动兜底完成导出）。
4. **WinRT OCR 字形误识**：小字号中文偶见插空格或形近字（如 `自`→`目`、`音量`→`音里`），服务已做空白归一化与同形字兼容，并始终以 `DAWproject` XML 或原生 `Edit` `WM_GETTEXT` 作为最终校验权威。
5. **历史测试工程与快照占用磁盘**：遵守删除前确认规范，本次任务未自动删除任何 `runs/` 或 `screenshots/` 产物；用户验收完毕后可按需手动或授权清理旧运行目录（如旧的 `runs/dawproject_cache/`）。
