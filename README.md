# Clipy Local · 中文版

Clipy Local 在本机保留关键截图和带时间戳的文字资料。应用、CLI 和 Skill 共用设置。在列表中分别配置方舟 Agent Plan（默认）和方舟 API。列表中「当前」一列决定录制器和 CLI 使用的语音与文本服务。只有用户所选服务接收相应数据。

## 在一个目录中开发

这个仓库将 [Clipy 桌面端](https://github.com/clipy-recorder/clipy) 和 [Clipy CLI](https://github.com/clipy-recorder/clipy-cli) 的社区源码整合在同一个 Git 工作区。直接修改 `desktop/`、`cli/`、[Skill](cli/skills/clipy/SKILL.md) 和 `plugins/`，在根目录构建、测试和提交。CLI 使用桌面端的 Rust 语音识别程序。

以下构建步骤适用于 Apple Silicon Mac。准备 Git 2.43+、Python 3.10+、Node.js 22+、pnpm 10、稳定版 Rust 和 Xcode 命令行工具。导入视频需要本机 FFmpeg。首次构建要联网下载公开源码与依赖。

```bash
git clone https://github.com/luohao-brian/clipy.git
cd clipy
npm run setup:local
# 新 Mac 首次创建签名身份
/usr/bin/python3 desktop/scripts/sign-local-macos.py --init
npm run build:local
# 完成录制并退出旧版后，安装本次构建
npm run install:mac
```

构建得到 `desktop/src-tauri/target/release/bundle/macos/Clipy Local.app` 和 `cli/dist/`。开发中可单独执行 `npm run build:desktop` 或 `npm run build:cli`。在根目录用 `node cli/dist/index.js --version` 核对命令行版本。[CLI 安装说明](cli/README.md)介绍了本地打包。通用 Skill 从 `cli/skills/clipy/SKILL.md` 安装到 `~/.agents/skills/clipy/SKILL.md`。

首次运行 `npm run setup:local` 会恢复锁定版本的公共图标、提示音、分割模型和测试媒体。它们仅保存在被忽略的本地路径。再次执行 `npm run assets` 可补齐缺失资源，已修改的文件会保留并提示检查。

## 在 CUA 桌面使用

Linux X11 和 Windows 桌面可以安装本地版应用、CLI、Skill 和 stdio MCP 服务。在同一桌面调用 `environment_software` 查找 `clipy`，用 `mcp_list_tools` 传入 `{"server_id":"clipy"}` 即可查看工具。首次调用 `open_app` 启动录制器，首次录制需在该桌面确认允许。录制和导入结果保存在该桌面的资料库。每台桌面有各自的模型配置和授权。

[CLI 和 MCP 说明](cli/README.md)列出了调用参数、打包安装步骤，以及轻量模式和完整模式的区别。

## 录制与设置

1. 打开「设置 → 模型与转写」，点击接入点名称进入该服务的独立配置页。方舟 Agent Plan 的语音和文本共用一把密钥。方舟 API 需要分别填写方舟文本密钥和豆包语音 X-Api-Key。「保存配置」只更新选中服务的密钥和模型，其他服务的草稿会保留到离开本页。回到列表，点击「当前」列的单选框即可切换，录制器和 CLI 下次处理时生效。输入框留空可保留原密钥。点击眼睛可显示输入内容，查看已保存的密钥需要本机验证。切换窗口或等待 15 秒会自动隐藏。
2. 语音识别使用豆包流式语音识别 2.0 普通话。文本模型根据转写和交互线索选取时间点，也用于会议纪要。默认使用 Doubao Seed 2.1 Lite，可选择 DeepSeek V4.1 Flash、GLM 5.3 Flash。两种服务各自记住文本模型。截图由本机提取，模型没有查看画面。
3. 从录制器选择要演示的窗口，需要旁白时打开麦克风，开始录制后操作并讲解。停止后在本地资料库打开录制。默认根目录为 `~/Movies/Clipy`，默认长期保存。可在应用中更改目录。已有安装也可在应用配置目录的 `default-library.json` 用 `folder` 指定本机绝对路径，应用内的明确选择优先。
4. 在本机运行 `clipy doctor --json` 确认 `local`、`provider`、`hasKey`、`speechProvider`、`hasSpeechKey` 和当前应用状态。两项服务应一致，旧配置如有混用会暂停远程处理，进入要使用的接入点，确认模型后点击「修复并使用此配置」。CLI 录制默认关闭麦克风和系统音频，可按需启用。

## 保存方式

新录制默认使用轻量模式。在「设置 → 偏好设置 → 录制文件 → 保存方式」可切换完整模式。录制开始时确定本条设置，既有录制不受影响。轻量模式在转写、选帧、截图和 AREC 校验成功后移除 MP4，保留截图、转写和结构化 JSON。异常、缺帧或处理不完整时保留视频。完整模式始终保留视频。录制开启独立会议音轨时，等待会议处理成功再清理视频，会议分轨单独保留。

单次录制或导入可在 `clipy record`、`clipy session start`、`clipy context import` 后加 `--storage full` 或 `--storage light`，不会更改偏好设置。导入只清理新目录中的工作副本，源文件始终保留。需要回放、重新转写、检查短暂闪烁或动画时，录制前选完整模式。

读取时用 `clipy context read "/绝对路径/recording.arec" --json` 检查 `storageMode`、`videoRetained`、`storageWarning` 和正文中的处理状态。轻量录制没有原片是正常情况。按相对路径核对截图，结合 `frames.json` 和 `recording.cursor.json`（如有）还原时间顺序。仅在视频存在并获授权时回看，截图之间的变化无法从静帧推断。

目录整体迁移可保留相对链接。录制期间，已开启的麦克风与系统音频混音后每 200 毫秒一包发送。全程静音跳过识别。中间结果暂存于本次录制目录的 transcript.live.json，结束时清理。停止后写入最终转写与词级时间。取消会停止后续发送，已发出的音频无法撤回。识别失败保留本机视频，可手动重试。已有字幕可用 `clipy context import /路径/视频.mp4 --transcript /路径/字幕.srt` 跳过转写。已有资料用 `clipy context read /路径/recording.arec` 在本机直接读取。

选中的点击和语音关联点击各取前后两帧。前帧取按下前 80 毫秒，后帧取松开后 560 毫秒，遇到下一次点击或录制结束会提前截取。实际解码时间落在错误一侧时会标明缺口。`frames.json` 中的 `clickAtMs` 指点击，`frameTimeMs` 指视频实际帧，`clickPhase` 区分前后。间隔过短、长动画或异步请求可能需要回看原视频。

### macOS 权限和设置向导

录制屏幕或窗口需要「屏幕与系统音频录制」权限。屏幕可用时，重新启动直接进入菜单栏录制器。需要旁白或摄像头时再单独授权相应设备。麦克风尚未获准时，设备列表和音量预览不会主动申请权限，选择带麦克风录制后才会询问。

「辅助功能」用于读取点击位置的控件信息、自动粘贴等可选功能。可在设置向导末页手动打开系统设置。macOS 可能将它列在「隐私与安全性 → 设备控制和数据访问」。它不会阻挡录屏、转写或完成向导。

早期临时签名的权限可能绑定旧程序的哈希，所以系统开关开启时，新进程仍可能被拒绝。各项授权独立保存。只有需要上述可选功能且确认旧授权失效时，才需要在对应列表中移除旧的 Clipy Local，重新添加 `/Applications/Clipy Local.app` 并按系统提示确认。已经可用的录屏权限可保持原样。

同一台 Mac 升级时复用本机签名，无需再次初始化。`npm run install:mac` 只安装本地版，替换前验证新旧应用的标识、证书要求和签名，目标固定为 `/Applications/Clipy Local.app`。身份不一致时会保留旧应用，请恢复原签名身份后再构建。安装器不会重置系统权限，也不会把首次使用、已撤销或拒绝的授权改成允许。[Linux 和 Windows 的升级说明](cli/README.md#打包并安装到-linux-或-windows)涵盖用户数据和 MCP 注册。

## 数据流

人工标记（`mark`、`--note`）保存在 `agent-marks.json` 和 AREC 的 `Agent marks` 段落中，按时间在本机截图。同一时刻可共用截图，完整标记分别保留。`transcript.json` 只保存语音转写或导入的字幕。没有转写或字幕时跳过文本模型，保留标记和操作规则选出的画面。

| 服务 | 内容与接收域名 | Agent Plan 路径 | 标准 API 路径 |
| --- | --- | --- | --- |
| 实时语音 | 录屏混音，`wss://openspeech.bytedance.com` | `/api/v3/plan/sauc/bigmodel_async` | `/api/v3/sauc/bigmodel_async` |
| 文件转写 | 重试、听写、会议分轨或导入视频的音频，`wss://openspeech.bytedance.com` | `/api/v3/plan/sauc/bigmodel_nostream` | `/api/v3/sauc/bigmodel_nostream` |
| 文本 | 选帧所需的转写或字幕和操作信息，或纪要所需的会议文字、标题和应用信息，`https://ark.cn-beijing.volces.com` | `/api/plan/v3/chat/completions` | `/api/v3/chat/completions` |

系统钥匙串分开保存密钥，`~/Library/Application Support/online.clipy.local/agent-plan.json` 只存服务选择及模型 ID。没有对应钥匙串记录时，进程可读取 `ARK_AGENT_PLAN_API_KEY`（套餐）、`ARK_API_KEY`（标准文本）或 `ARK_TTS_X_API_KEY`（标准语音）。桌面录制目录中的 `disclosure.json` 记录拟发送的接收方。请求失败不会切换服务。语音识别失败可在本地资料库重试。文本选帧失败会保留规则生成的时间点并记录原因。会议区分麦克风和通话轨，通话对端合并显示。

本地 CLI 从 [cli](cli) 构建，Skill 文件安装在 `~/.agents/skills/clipy/SKILL.md`。直接读取现成 AREC 无需调用模型。只将内容交给你允许的 Agent，外部 Agent 自己使用的模型由其宿主管理。

## 保留 macOS 应用身份

首次在新的 Mac 上构建前，进入 `desktop` 运行 `/usr/bin/python3 scripts/sign-local-macos.py --init`。只需初始化一次。加密的签名身份保存在 `~/Library/Application Support/ClipyLocalBuild/identity.p12`，密码在本机钥匙串。保留这两项，勿提交或分发。构建不会向系统添加信任根，也不会读写系统隐私授权数据库。

以后在 `desktop` 运行 `pnpm run tauri:build`。看到「Clipy Local 签名验证通过」后，退出空闲的 Clipy Local，用 `src-tauri/target/release/bundle/macos/Clipy Local.app` 更新 `/Applications/Clipy Local.app`。安装前可用以下命令核对签名。

```bash
codesign --verify --deep --strict "src-tauri/target/release/bundle/macos/Clipy Local.app"
codesign -d -r- "src-tauri/target/release/bundle/macos/Clipy Local.app"
```

本地证书只用于本机开发安装。指定要求应同时包含 `online.clipy.local` 和固定的证书指纹。直接使用原始 Tauri 命令、运行调试二进制或更换证书会改变应用身份。首次使用新身份时需按 macOS 提示为录屏等功能单独授权，系统可能定期要求再次确认。

## 同步社区和提交

[版本锁](upstream.lock.json) 记录两个上游的提交、筛选后的基线树和本地资源的 Git 对象 ID。日常改动保存在本仓库的提交里。同步时以旧基线为共同祖先，对当前源码和新社区版本做三方合并。上游分支和未经筛选的媒体历史不会成为本仓库的提交祖先。

1. 提交当前修改，保持工作区干净。执行 `npm run sync` 查看两个上游的最新提交和差异。默认只预览。
2. 复核提议的完整 SHA 后执行 `python3 tools/upstream.py sync --app "$APP_SHA" --cli "$CLI_SHA" --apply`。命令只更新本地文件和暂存区。出现冲突、未知文件类型或本机文件重名时会停止。
3. 查看 `git diff --cached`，运行 `npm run test:local`。原生测试在 `desktop` 执行 `bash scripts/test-rust.sh --locked --release --lib`。共享包另用 `pnpm install --frozen-lockfile && pnpm test` 验证。
4. 在这个目录执行 `git commit` 和 `git push origin main`。`python3 tools/upstream.py verify` 可独立复核基线。发生冲突时先依据输出列出的文件移植本地改动，再试合并。不要将原始社区分支直接合入公开分支。

## 发布安全

`.gitignore` 排除录制、截图、音轨、转写、轨迹、签名、密钥和本机配置。每个开发克隆都要单独启用本地检查。安装支持命名钩子的 Git 2.56+ 和 Gitleaks 8.30+，并为当前仓库配置 GitHub 提供的 noreply 提交邮箱。

```bash
python3 tools/privacy.py install
python3 tools/privacy.py audit
```

提交检查读取暂存区。推送检查覆盖待发布分支的完整历史，包括后续已删除的文件。更新检查脚本后再次运行安装命令。GitHub Actions 在推送后复核。提交前仍请查看差异，尤其注意日志片段、用户数据和测试文本。

## 项目来源

这是独立维护的中文本地版。桌面端沿用 [Apache 2.0](LICENSE) 和 [版权声明](NOTICE)，CLI 保留 [MIT](cli/LICENSE) 和 [Apache 2.0](cli/LICENSE-APACHE) 许可。2026 年 12 月加入本机录制、方舟双通道、轻量存储及单仓库构建和维护流程。社区版原始文档见 [桌面端仓库](https://github.com/clipy-recorder/clipy) 和 [CLI 仓库](https://github.com/clipy-recorder/clipy-cli)。
