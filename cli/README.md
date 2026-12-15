# Clipy Local CLI

此分支在 macOS 上通过本机 Unix 套接字控制 Clipy Local。AREC 与截图保存在用户目录中。在「设置 → 模型与转写」列表中分别配置方舟 Agent Plan（默认）和方舟 API。点击名称进入详情，「保存配置」只保存所选服务。在列表的「当前」列选择接入点，语音和文本一起切换。每套服务独立选择预设文本模型。录制时已开启的音轨随录制实时发送到该服务，停止后在本机提取关键点击前后画面。运行 `clipy --help` 查看本地命令。

桌面端和 CLI 共用 `~/Library/Application Support/online.clipy.local/agent-plan.json` 中的服务选择和模型 ID。密钥保存在 macOS 钥匙串。没有对应记录时可用 `ARK_AGENT_PLAN_API_KEY`（套餐）、`ARK_API_KEY`（标准文本）或 `ARK_TTS_X_API_KEY`（标准语音）。用 `clipy doctor --json` 确认 `provider` 与 `speechProvider` 一致，并检查两项密钥状态。旧配置中两项服务若不一致，需在所选接入点的详情中修复并使用该配置。首次录屏请在系统设置中为 Clipy Local 授权。

导入视频使用本机 Homebrew 的 ffmpeg，并保留源文件。传入 `--transcript 字幕.srt` 可跳过语音识别。文本选帧只使用转写和必要的操作信息，截图由本机提取。

## 保存方式

新录制默认使用轻量模式。在「设置 → 偏好设置 → 录制文件 → 保存方式」可切换完整模式。录制开始时确定本条设置，既有录制不受影响。轻量模式在转写、选帧、截图和 AREC 校验成功后移除 MP4，保留截图、转写和结构化 JSON。异常、缺帧或处理不完整时保留视频。完整模式始终保留视频。录制开启独立会议音轨时，等待会议处理成功再清理视频，会议分轨单独保留。

单次录制或导入可在 `clipy record`、`clipy session start`、`clipy context import` 后加 `--storage full` 或 `--storage light`，不会更改偏好设置。导入只清理新目录中的工作副本，源文件始终保留。需要回放、重新转写、检查短暂闪烁或动画时，录制前选完整模式。

读取时用 `clipy context read "/绝对路径/recording.arec" --json` 检查 `storageMode`、`videoRetained`、`storageWarning` 和正文中的处理状态。轻量录制没有原片是正常情况。按相对路径核对截图，结合 `frames.json` 和 `recording.cursor.json`（如有）还原时间顺序。仅在视频存在并获授权时回看，截图之间的变化无法从静帧推断。

## 构建与验证

在项目的 cli 目录构建，默认复用同一工程 ../desktop 的前端依赖和语音识别源码。可通过 `CLIPY_DESKTOP_SOURCE` 指定另一份桌面端源代码。需要 Node 22 以上和 Rust。执行 `npm ci --ignore-scripts`、`npm test` 后，通过 `npm pack --ignore-scripts` 制作本机包。仅打包本地命令及使用同一份 Rust 实现的语音助手。使用 `npm install --global --ignore-scripts ./clipy-cli-0.24.0-local.6.tgz` 安装，并将 `skills/clipy/SKILL.md` 安装到 `~/.agents/skills/clipy/SKILL.md`。

直接阅读已有 AREC 无需网络。模型调用失败时不切换供应商，CLI 报告部分结果并返回非零退出码。操作步骤见 [本地技能](skills/clipy/SKILL.md)。
