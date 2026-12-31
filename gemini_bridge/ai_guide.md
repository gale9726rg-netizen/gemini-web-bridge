# Gemini Web Bridge：给 AI 调用方的速查

你在调用一个**本地网页生图桥**：任务进入本地队列，浏览器里已登录的 Gemini（默认，Nano Banana）或 ChatGPT 网页由插件自动操作生图，原图保存到本机并返回文件路径。你看不到浏览器，只能通过工具或 HTTP 接口交互。

## 1. 先检查再提交
- 调 `bridge_status`（HTTP：`GET /api/status`）。`runner_online=false` 表示浏览器插件不在线，任务会一直排队，应提醒用户打开 Gemini 页面并点插件面板的「开始」。
- `paused=true`：看 `pause_reason`。额度用完会按页面提示的恢复时间自动暂停后恢复；需要人工验证/登录时要等用户处理后 `resume`。
- `drift_alert` 非空：网页可能改版，见第 5 节。

## 2. 生图
- 一张图：`generate_image(prompt, ...)`，默认最多等 4 分钟。到时没完成会返回任务 `id` 和当前 `status`，任务仍在执行：**用 `wait_job([id])` 接着等，不要重新提交**。
- 多张/批量：逐个 `submit_image_job` 拿 id，再 `wait_job([ids])`。
- 防重复：相同请求（提示词、参考图、站点、修改指令、输出位置都相同）30 分钟内再次提交，会直接返回原任务（`deduplicated=true`），不会重复生图、重复耗额度。确实想用同一提示词再生一版时传 `allow_duplicate=true`。HTTP 调用方可自己传 `dedupe_key`。
- 参数：
  - `reference_images`：本机图片**绝对路径**列表（可空，可多张，单张 ≤15MB）。只接受真实的 png/jpg/webp/gif（按文件内容判断），其他文件会被拒绝（400）。
  - `provider`：`"gemini"`（默认）或 `"chatgpt"`。
  - `output_dir` / `output_name`：保存位置和文件名（不含扩展名；扩展名按实际格式，可能是 png / jpg / webp）。同名文件已存在时**不会覆盖**，自动另存为 `名字_v2`、`名字_v3`…；确实要覆盖时传 `overwrite=true`。以返回的 `result_paths` 为准，不要自己拼路径。
  - `temporary_chat`：不填按站点默认——Gemini 每个任务开独立临时对话，ChatGPT 开普通新对话。
- 结果原样保存，不裁切不转码；需要裁切、改尺寸、转格式请在拿到 `result_paths` 后自己处理。
- Gemini 一次可能出多张（免费最多 4 张，Pro/Ultra 10 张），会全部保存为 `名字`、`名字_2`、`名字_3`…；想要几张就在提示词里写明。
- 透明背景：提示词写明「透明背景 / transparent background，不要桌面和背景」。插件优先走官方「下载完整尺寸」，保存日志会标注「含透明通道」；没有该标注说明不是真透明，可重试或改提示词。若不需要透明通道（如纯白底商品图），HTTP 提交时可传 `metadata={"grab_mode": "blob_first"}` 直接秒取页面原生无水印预览图（`1248×832` / `1024×1024`），避开后台窗口自动下载拦截。
- 比例：在提示词里写（如「16:9 横版」「1:1」）。

## 3. 多轮修图（edits）
- 在同一任务里传 `edits=["把椅子改成蓝色", "在左边加一盏台灯"]`：首图出来后，插件在**同一对话**里按顺序发送这些修改指令。
- 每轮结果都保存：首轮 `名字`，第 k 轮 `名字_ek`（一轮多张再加 `_2`）。返回的 `result_steps` 与 `result_paths` 一一对应，0 为首轮，k 为第 k 条修改。通常最后一轮就是最终图。
- 修改指令要具体，并说明哪些不变（如「只改椅子颜色，其余构图、光线保持不变」）。
- 每轮出图后**立刻保存**。中途某轮失败时，已出的图不会丢；自动重试会用上一轮结果作参考图、开新对话**从下一轮接着改**，不会从头重生。任务最终失败时，`result_paths` 里仍有已完成轮次的图，`completed_step` 是最后完成的轮次。
- 单轮等待上限 `timeout_sec`（默认 240 秒）。多轮任务总时长长，建议 `submit_image_job` + 多次 `wait_job`。
- 对已完成的任务追加修改：把它最后一轮的结果图作为 `reference_images` 新建任务。

## 4. 失败与重试
- 任务状态：`queued` → `running` → `done` / `failed` / `cancelled`。失败看 `error_code` 和 `error`。
- 常见 `error_code`：
  - `quota`：生图额度用完，任务自动回队列，不计失败次数，恢复后自动继续，无需重提。
  - `challenge`：需要人工验证或登录，提醒用户处理后恢复。
  - `refused`：模型拒绝生成，改写提示词后新建任务，不要原样重试。
  - `no_image` / `timeout`：没出图或超时，可 `retry_job` 一次；反复出现多半是页面改版。
  - `editor` / `send` / `upload` / `temporary_chat`：页面元素找不到，属于改版类问题，见第 5 节。
- 默认失败自动重试 1 次（`max_attempts=2`）。不要对同一提示词无限重提。

## 5. 自动诊断与页面改版
- 同一站点连续 2 次改版类失败时，插件会自动跑诊断，报告存到本机 `bridge_workspace/diagnostics/`（`latest.json`），`bridge_status` 的 `drift_alert` 会出现「可能页面改版」预警；之后任一任务成功即清除。
- 遇到 `drift_alert` 时：暂停大批量提交，告诉用户把 `bridge_workspace/diagnostics/latest.json`、`bridge_workspace/failures/` 最新文件和插件面板日志发给维护者。选择器修好后会通过 GitHub 自动下发（服务每 6 小时拉取，或用户运行 `python -m gemini_bridge selectors --update`），无需重装插件。
- 你不需要也无法自己修改网页选择器。

## 6. 其他工具
- `get_job(id)`：查询单个任务。`list_jobs(status, tag, provider, limit)`：列出任务。
- `retry_job(id)`：把失败或取消的任务放回队列（多轮任务做到一半的，从下一轮接着做；其他任务从头重做，旧文件保留不覆盖）。`cancel_job(id)`：取消任务。
- 本地服务设置了访问口令时，MCP/客户端需要环境变量 `GEMINI_BRIDGE_TOKEN`；报 401 就提醒用户配置。
- `tag` 可用来给一批任务分组（如 `banner/2026-12`），之后按 tag 查询。
