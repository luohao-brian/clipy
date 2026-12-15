# Clipy Local · /watch

读取本机视频或 AREC，核实讲解、时间戳和截图。只使用本地版 CLI 和所选方舟服务。

使用前执行 `clipy doctor --json`，确认本地版和所选服务（`ark-agent-plan` 或 `ark-api`）。从「设置 → 模型与转写」配置密钥。使用本机文件路径。录屏和关键截图保存在本机，识别音频和分析文本时会请求方舟。

命令由本机 watch Skill 生成，请在项目根目录运行 `node scripts/gen-gemini-watch.mjs` 更新。
