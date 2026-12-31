# Clipy Local CLI

人工标记（`mark`、`--note`）保存在 `agent-marks.json` 和 AREC 的 `Agent marks` 段落中，按时间在本机截图。同一时刻可共用截图，完整标记分别保留。`transcript.json` 只保存语音转写或导入的字幕。没有转写或字幕时跳过文本模型，保留标记和操作规则选出的画面。

CLI 通过本机 Unix 套接字（macOS、Linux）或 Windows 命名管道控制 Clipy Local。AREC 与截图保存在用户目录中。在「设置 → 模型与转写」列表中分别配置方舟 Agent Plan（默认）和方舟 API。点击名称进入详情，「保存配置」只保存所选服务。在列表的「当前」列选择接入点，语音和文本一起切换。每套服务独立选择预设文本模型。录制时已开启的音轨随录制实时发送到该服务，停止后在本机提取关键点击前后画面。运行 `clipy --help` 查看本地命令。

桌面端和 CLI 共用应用数据目录中 `agent-plan.json` 的服务选择和模型 ID。默认位置如下。

| 平台 | 应用数据 | 凭据存储 |
| --- | --- | --- |
| macOS | `~/Library/Application Support/online.clipy.local` | 钥匙串 |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/online.clipy.local` | Secret Service 和 `secret-tool` |
| Windows | `%APPDATA%\online.clipy.local` | 当前用户的 DPAPI |

没有对应记录时可用 `ARK_AGENT_PLAN_API_KEY`（套餐）、`ARK_API_KEY`（标准文本）或 `ARK_TTS_X_API_KEY`（标准语音）。用 `clipy doctor --json` 确认 `provider` 与 `speechProvider` 一致，并检查两项密钥状态。旧配置中两项服务若不一致，需在所选接入点的详情中修复并使用该配置。首次录屏请在系统设置中为 Clipy Local 授权。

导入视频使用本机 FFmpeg，并保留源文件。传入 `--transcript 字幕.srt` 可跳过语音识别。文本选帧只使用转写和必要的操作信息，截图由本机提取。

## 通过 MCP 调用

`clipy mcp` 在标准输入输出上提供服务。CUA 会按桌面的软件记录自动启动它。先在目标桌面用 `environment_software` 查找服务，用 `mcp_list_tools` 查询 `server_id` 为 `clipy` 的工具。以下是传给 `mcp_call_tool` 的参数，逐条调用并替换上一步返回的 ID 和路径。

```jsonl
{"server_id":"clipy","tool_name":"open_app","arguments":{}}
{"server_id":"clipy","tool_name":"list_sources","arguments":{"query":"演示窗口"}}
{"server_id":"clipy","tool_name":"start_recording","arguments":{"window":"123","storage":"full","maxSeconds":180}}
{"server_id":"clipy","tool_name":"mark","arguments":{"recordingId":"返回的录制编号","text":"提交表单"}}
{"server_id":"clipy","tool_name":"stop_recording","arguments":{"recordingId":"返回的录制编号"}}
{"server_id":"clipy","tool_name":"read_arec","arguments":{"path":"/本机路径/recording.arec"}}
```

- CUA 只读调用可查询 `doctor`、`recording_status`、`job_status`、`list_recordings` 和 `read_arec`。枚举其他窗口、打开应用、录制和导入需要相应的额外权限。
- `doctor` 和 `open_app` 返回录制器状态与模型配置。检查 `app.edition`、`app.phase` 和 `app.signedIn`。模型缺少凭据时 `ok` 为 false，静音录制、规则选帧和读取仍可使用。选定的服务需要在各桌面单独配置。
- 录制只选一个窗口或显示器，传入字符串 ID。默认关闭麦克风和系统音频。仅在用户要求时开启 `mic` 或 `systemAudio`。Windows 使用 WGC 窗口源，Linux X11 使用 XComposite。首次授权在 Clipy 窗口内确认。
- 用 `recording_status` 查看进度，`agentSession.storageMode` 是本次选择，顶层 `storageMode` 是默认值。只操作自己启动的录制。放弃录制需 `abort_recording` 并提供 `recordingId` 和 `discard=true`。定时录制可直接用 `record`，提供窗口和 `seconds`。
- 用 `import_video` 导入桌面上的视频，`path` 和可选的 `transcript`、`out` 都用本地绝对路径。用 `list_recordings` 在当前资料库查找 AREC。列表和正文用返回的 `nextOffset` 作为下一页的 `offset`。
- 收到 `jobId` 时，保持同一 CUA 会话，用 `job_status` 轮询到最终回执。首次录制可能在等待授权。若处理仅部分成功，核对 `status`、`warnings`、`storageWarning` 和 `videoRetained`，保留回执中的 `arec` 路径。

若当前 CUA 版本只提供 `terminal`，可在目标桌面用 `clipy list` 枚举工具、`clipy describe start_recording` 获取参数、`clipy call doctor` 检查状态。每条 `call` 命令都启动本机 stdio MCP 并等待本次调用完成。可用 `clipy call list_sources '{"query":"演示窗口"}'`，也可用 `clipy call 工具名 -` 从标准输入读取 JSON。Windows 终端可使用 `clipy.cmd`。

## 打包并安装到 Linux 或 Windows

目标桌面需要 Node.js 22+。Linux 使用 X11、WebKitGTK 4.1、FFmpeg 及对应的桌面运行库。Windows 需要 WebView2。先构建 `cli/dist/index.js`，准备同一目标平台的 release 目录，包含启用 `tauri/custom-protocol` 的 `clipy-desktop` 和 `clipy-plan-asr`。Windows 目录还需有匹配的 FFmpeg 和 Sherpa DLL、WebView2 加载器、`segmentation` 模型。FFmpeg 目录需有 `bin/ffmpeg.exe` 和许可证。构建机在仓库根目录按目标选择一个命令，输出目录须为新目录。

```bash
node scripts/package-desktop.mjs linux "$RELEASE" "$OUTPUT"
node scripts/package-desktop.mjs win32 "$RELEASE" "$OUTPUT" "$FFMPEG_DIR"
```

将输出目录传到目标桌面，核对文件哈希，在该目录执行 `node install-desktop.mjs install`。应用、启动器、菜单入口、Skill 和用户级 CUA 记录会一同安装。打开新会话后执行 `clipy --version` 并核对 MCP 工具。升级或卸载前退出空闲的 Clipy Local。卸载命令为 `node install-desktop.mjs uninstall`，保留录制、设置和授权。若安装文件已被手动修改，安装器会停止并保留文件。

日常升级在同一用户下直接执行新包的 `install`。安装器会在替换前读取暂存程序内嵌的应用标识和版本类型，确认是 `online.clipy.local` 的本地版，并校验固定的安装和用户数据路径。Linux 使用 `$XDG_DATA_HOME/online.clipy.local`（默认 `~/.local/share/online.clipy.local`），Windows 使用 `%APPDATA%\online.clipy.local`。应用内的录制选择保存在其中的 `agent-consent.json`。升级保留允许或拒绝的选择，安装包不能携带此文件。首次录制仍需确认。更换用户、数据目录或系统隐私策略后应重新核对实际授权。

## 保存方式

新录制默认使用轻量模式。在「设置 → 偏好设置 → 录制文件 → 保存方式」可切换完整模式。录制开始时确定本条设置，既有录制不受影响。轻量模式在转写、选帧、截图和 AREC 校验成功后移除 MP4，保留截图、转写和结构化 JSON。异常、缺帧或处理不完整时保留视频。完整模式始终保留视频。录制开启独立会议音轨时，等待会议处理成功再清理视频，会议分轨单独保留。

单次录制或导入可在 `clipy record`、`clipy session start`、`clipy context import` 后加 `--storage full` 或 `--storage light`，不会更改偏好设置。导入只清理新目录中的工作副本，源文件始终保留。需要回放、重新转写、检查短暂闪烁或动画时，录制前选完整模式。

读取时用 `clipy context read "/绝对路径/recording.arec" --json` 检查 `storageMode`、`videoRetained`、`storageWarning` 和正文中的处理状态。轻量录制没有原片是正常情况。按相对路径核对截图，结合 `frames.json` 和 `recording.cursor.json`（如有）还原时间顺序。仅在视频存在并获授权时回看，截图之间的变化无法从静帧推断。

## 构建与验证

在项目的 cli 目录构建，默认复用同一工程 ../desktop 的前端依赖和语音识别源码。可通过 `CLIPY_DESKTOP_SOURCE` 指定另一份桌面端源代码。需要 Node 22 以上和 Rust。执行 `npm ci --ignore-scripts`、`npm test` 后，通过 `npm pack --ignore-scripts` 制作本机包。仅打包本地命令及使用同一份 Rust 实现的语音助手。使用 `npm install --global --ignore-scripts ./clipy-cli-0.24.0-local.9.tgz` 安装，并将 `skills/clipy/SKILL.md` 安装到 `~/.agents/skills/clipy/SKILL.md`。

直接阅读已有 AREC 无需网络。模型调用失败时不切换供应商，CLI 报告部分结果并返回非零退出码。操作步骤见 [本地技能](skills/clipy/SKILL.md)。
