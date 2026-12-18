# Gemini Web Bridge

通用的「浏览器插件自动操控 **Gemini（默认） / ChatGPT** 网页端生图」小工具。
任何工作流只管提交 **提示词**（参考图可选，0 张或多张都行；默认走 Gemini，需要时传 `provider="chatgpt"` 切到 ChatGPT），拿回 **图片文件路径**。
图片按原图原样保存，不裁切、不转码、不限尺寸；尺寸和比例写在提示词里由模型决定。

```
你的工作流 ──HTTP/Python──▶ 本地桥接服务 ◀──轮询── Chrome 插件 ──操控──▶ gemini.google.com（默认）
   (submit / wait)          (任务队列+存图)         (各站点按 provider 领任务)  └─ chatgpt.com（可选）
```

## 1. 安装（一次）

### 1.1 安装 Python 依赖

```powershell
cd D:\AIWorkSpace\通用工具\gemini-web-bridge
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

### 1.2 加载浏览器插件（Chrome / Ego 等 Chromium 浏览器）

1. 在浏览器地址栏输入 `chrome://extensions/` 并回车，打开「扩展程序」管理页。
2. 打开页面右上角的 **「开发者模式」** 开关。
3. 点击左上角 **「加载已解压的扩展程序」**，选中本项目的 `extension` 目录（**注意选到 `extension` 这一层，该目录下直接包含 `manifest.json`**）：

```text
D:\AIWorkSpace\通用工具\gemini-web-bridge\extension
```

4. 确认扩展列表中出现 **`Gemini & ChatGPT Web Bridge Runner`**（版本与当前仓库一致，如 `1.0.0`）且开关已启用。
5. 打开或刷新 `https://gemini.google.com/app`（若使用 ChatGPT 则打开 `https://chatgpt.com/`），页面右下角出现悬浮控制面板即说明加载成功。
6. **后续更新代码后如何生效**：回到 `chrome://extensions/`，点击该扩展卡片上的 **刷新（↻）** 按钮重载，再刷新已打开的 Gemini / ChatGPT 页面即可，无需删除重装。

## 2. 每次使用

```powershell
.\start.ps1 -Open                       # 默认启动服务并打开 Gemini (https://gemini.google.com/app?bridge=1)
.\start.ps1 -Open -Provider chatgpt     # 打开 ChatGPT 页 (https://chatgpt.com/?bridge=1)
.\start.ps1 -Open -Provider both        # 同时打开 Gemini 和 ChatGPT 两个标签页，各自领对应任务
```

页面右下角出现「Gemini Web Bridge」或「ChatGPT Web Bridge」面板：点 **开始**（或带 `?bridge=1` 打开、或勾「自动」）。
面板自带**当前批次实时进度条**（显示总任务数、已完成数、失败数与百分比，折叠时标题栏显示 `已完成/总数` 徽章，多窗口并发时还会显示 `N并发` 徽章，刷新后自动保持）。插件空闲时每 5 秒问一次队列，有任务就自动执行，页面可以一直开着。

### 多账号多窗口并发

支持同时打开多个不同账号的浏览器窗口连到同一个本地服务（`127.0.0.1:8765`），自动并行分担队列任务且**不会重复派发**：

- **推荐方式**：为每个账号建立独立 Chrome 配置文件（Profile），各自加载同一份 `extension` 目录并打开独立可见窗口（避免最小化导致浏览器休眠标签页）；也支持同一 Profile 下多开 `/u/0`、`/u/1` 独立窗口。
- **自动隔离**：每个窗口自动生成独立 `worker_id`（保存在 `sessionStorage`，刷新不变）。单个账号触发额度用完（`quota`）或验证（`challenge`）时，**只暂停该窗口**，其他账号窗口继续自动消化剩余队列；同 Profile 并发下载通过后台 FIFO 捕获槽队列串行落盘，不互相顶掉、不串图。
- **按窗口控制**：`python -m gemini_bridge status` 可查看各在线窗口状态；`python -m gemini_bridge pause/resume -p gemini -w <worker_id>` 可单独暂停/恢复指定窗口（不传 `-w` 则作用于整个站点）。

**第一次用 / 页面改版后，先点面板上的「诊断」**：逐项检查输入框、新对话、临时对话、上传、生成图、下载按钮能否定位，
结果显示在面板里，同时存到 `bridge_workspace/diagnostics/` 并复制到剪贴板。建议先在页面里手动生成一张图再点诊断，这样生成图和下载按钮也能一起检测。
命令行查看：`python -m gemini_bridge diag [--provider chatgpt]`。

## 3. 从工作流里调用

**Python（推荐）**
```python
from gemini_bridge import GeminiBridgeClient
bridge = GeminiBridgeClient()
paths = bridge.generate("提示词…")                                    # 默认走 Gemini
paths = bridge.generate("提示词…", reference_images=["D:/refs/a.jpg"],  # 带参考图
                        output_dir="D:/out", output_name="a_hero")
paths = bridge.generate("提示词…", provider="chatgpt", output_dir="D:/out")  # 显式指定走 ChatGPT
```
批量：`bridge.submit_many([...])` 之后 `bridge.wait(ids)`。

**命令行**
```powershell
python -m gemini_bridge gen "提示词或 prompt.txt" -o D:/out -n a_hero                # 默认 Gemini
python -m gemini_bridge gen "提示词" -p chatgpt -o D:/out -n a_hero                  # 指定 ChatGPT
python -m gemini_bridge gen "提示词" -r D:/refs/a.jpg -r D:/refs/b.jpg -o D:/out     # 参考图可选、可多张
python -m gemini_bridge batch jobs.json --wait
python -m gemini_bridge import-txt D:/AIWorkSpace/Banner更新/gemini_workspace/tableware/ready   # 兼容旧 .txt 任务
python -m gemini_bridge status | list | retry <id> | cancel <id> | pause | resume
python -m gemini_bridge diag [-p chatgpt]                 # 最近一次诊断报告
python -m gemini_bridge selectors [--init] [-p chatgpt]   # 查看 / 生成选择器覆盖文件
python -m gemini_bridge prune [--days 30]                 # 清理旧历史任务 JSON、日志与现场（不删输出图）
```

**任何语言（HTTP）**：`POST http://127.0.0.1:8765/api/jobs`，轮询 `GET /api/jobs/{id}` 直到 `status` 为 `done`，读 `result_paths`。

### 任务字段

| 字段 | 默认 | 说明 |
|---|---|---|
| prompt | 必填 | 提示词（换行会自动压成一行再写入） |
| provider | `"gemini"` | 生图站点：`"gemini"`（默认）或 `"chatgpt"`；两个站点状态、限额暂停、选择器互不干扰 |
| reference_images | [] | 可选。本地图片路径，可多张，单张 ≤15MB；为空就是纯提示词生图 |
| output_dir / output_name | 工作区 outputs / 任务 id | 结果位置；扩展名按图片实际格式；多图时追加 `_2`、`_3` |
| temporary_chat | 按站点 | 不填时 Gemini 每个任务开新的临时对话，ChatGPT 每个任务开新的普通对话；填 true/false 强制（CLI `--temp` / `--no-temp`） |
| edits | [] | 多轮修图：首轮出图后，在同一对话里按顺序发送这些修改指令，每轮的图都保存为 `名字_e1`、`名字_e2`…（一轮多张时再加 `_2`）；任务结果里 `result_steps` 标明每张图属于第几轮。CLI：`gen "提示词" -e "改成蓝色" -e "加一盏台灯"` |
| overwrite | false | 同名输出默认另存为 `_v2`、`_v3`；true 时覆盖 |
| dedupe_key | 空 | 去重键：30 分钟内同键且未失败/取消的任务直接返回原任务（`deduplicated: true`），窗口可用 `GEMINI_BRIDGE_DEDUPE_WINDOW`（秒）调整 |
| max_attempts | 2 | 失败自动重试次数 |
| timeout_sec | 240 | 单次等待生图上限 |
| priority | 0 | 越大越先做 |
| tag / metadata | | 业务分组与自定义信息，原样返回；`list --tag banner` 可按前缀筛选 |

## 4. 稳定性设计

> **访问口令（可选）**：`setx GEMINI_BRIDGE_TOKEN "自己定一串"` 后重启 `serve`，除 `/api/health` 外的接口都要带口令。插件面板的「口令」框填同样的值；Python 客户端、CLI 和 MCP 自动读同名环境变量（MCP 配置的 `env` 里也加上）。不设则保持原样（只允许本机访问）。

- **队列落盘**：每个任务一个 JSON（`bridge_workspace/jobs/`），服务重启不丢；执行中的任务会回到队列。
- **掉线回收**：插件领了任务却没回报（页面刷新、浏览器关了），超时后自动重新排队。
- **额度用完**：识别到 “limit resets / 已达到限额” 时，任务退回队列且**不计失败次数**；从提示里读出恢复时间（如 `resets 07:42`、`in 3 hours`、`明天 08:00`），暂停到那个点再多等 1 分钟后自动继续。读不出时暂停 30 分钟（`GEMINI_BRIDGE_QUOTA_PAUSE` 秒可调）。`resume` 可手动恢复。
- **拒绝/无图**：回复结束 20 秒仍无图 → 记 `refused` / `no_image`，按次数重试。
- **参考图上传三连**：粘贴 → 文件选择框 → 拖放，依次尝试，并以输入区出现缩略图为准；上传未完成不会点发送。
- **等图**：用 MutationObserver 监听页面，出图即响应；图片 2.5 秒不再变化才算定稿，避免抓到占位图。
- **取原图三级兜底**：① googleusercontent 地址换成 `=s0` 取原尺寸 → ② 点 Gemini 自带的「下载完整尺寸」按钮，通过 `onCreated` + `onChanged` + `downloads.search` 三路截获（兼容 `blob:null` 沙箱下载，落盘读取后自动删除下载目录临时文件）→ ③ 页面显示的图。日志会写明用了哪种方式和图片像素。
- **日志落盘与清理**：面板日志自动写到 `bridge_workspace/logs/runner-日期.log`；面板「复制日志」可一键复制，「清空日志」可清理当前面板日志与缓存并重新开始记录（不删历史磁盘日志）。
- **失败现场**：每次失败把出错步骤、输入区和最后一条回复的 HTML 存到 `bridge_workspace/failures/`，发给开发者即可定位。
- **刷新不中断**：Gemini 开临时对话会整页刷新，插件刷新后自动续做当前任务，面板日志保留（最多 200 行，按标签页）。
- **退回当前**：面板上的按钮可把卡住的任务退回队列。

## 5. Gemini 改版怎么办

1. 面板点「诊断」，看哪一项是 ✘。
2. **不用改插件**：运行 `python -m gemini_bridge selectors --init` 生成 `bridge_workspace/selectors.json`，在对应键里填新选择器后保存，约 10 秒内插件自动生效（面板日志会显示「已加载选择器覆盖」）。
   - 列表类（如 `editor`、`tempChat`）：填的项排在默认值前面优先尝试，默认值继续兜底。
   - 文字/正则类（如 `quotaText`）：写成 `"/表达式/i"`，整体替换默认值。
   - 所有可用键和默认值见插件自动生成的 `bridge_workspace/selectors.default.json`。
3. 确认稳定后，再把选择器合进 `extension/selectors.js` 的默认值。

### 远程选择器自动更新
- 仓库里的 `selectors/gemini.json`、`selectors/chatgpt.json` 是「远程层」：网页改版时只要在 GitHub 上改这两个文件，各台电脑的本地服务在启动时和每 6 小时自动拉取（缓存到 `bridge_workspace/selectors.remote.<站点>.json`），插件约 10 秒内热更新，**不用重装插件**。立即拉取：`python -m gemini_bridge selectors --update`。
- 仓库是私有的：给每台电脑设一个只读 token（GitHub → Settings → Developer settings → Fine-grained tokens，只勾这个仓库的 Contents: Read），然后 `setx GEMINI_BRIDGE_GITHUB_TOKEN "你的token"` 后重开终端。不设 token 时，拉不到就退回本地仓库里的 `selectors/` 文件（`git pull` 后生效）。
- 合并顺序：本机 `bridge_workspace/selectors.json`（手改，最优先）> 远程层 > 插件内置默认。关闭自动拉取：`setx GEMINI_BRIDGE_SELECTORS_URL off`。

### 连续失败自动诊断
同一站点连续 2 次因页面元素问题失败（`editor / send / upload / no_image / timeout / temporary_chat / error`），插件会就地自动跑一次诊断（10 分钟内最多一次），报告存到 `bridge_workspace/diagnostics/`（`trigger: "auto"`，附带失败的任务和步骤），面板和 `status` 里出现「可能页面改版」预警；之后任一任务成功即清除。阈值和冷却可用 `GEMINI_BRIDGE_AUTODIAG_AFTER`、`GEMINI_BRIDGE_AUTODIAG_COOLDOWN`（秒）调整。

## 5.5 MCP 接口（给 Antigravity / Claude Desktop / Cursor 等用）
1. 安装：`pip install -r requirements-mcp.txt`（需 Python 3.10+）。
2. 保持 `python -m gemini_bridge serve` 和浏览器插件在线。
3. 在客户端的 MCP 配置里加：

```json
{
  "mcpServers": {
    "gemini-web-bridge": {
      "command": "python",
      "args": ["-m", "gemini_bridge", "mcp"],
      "cwd": "D:\\AIWorkSpace\\通用工具\\gemini-web-bridge",
      "env": { "GEMINI_BRIDGE_URL": "http://127.0.0.1:8765", "PYTHONPATH": "D:\\AIWorkSpace\\通用工具\\gemini-web-bridge" }
    }
  }
}
```

AI 客户端连上时会自动收到一段简短说明（MCP `instructions`），并被引导先调 `get_usage_guide`：返回完整用法（多轮修图、多张图与透明 PNG 的保存规则、错误码怎么处理、自动诊断与改版预警）和当前队列/插件状态。同一份说明也是 MCP 资源 `bridge://guide`、HTTP `GET /api/guide`、命令 `python -m gemini_bridge guide`，源文件 `gemini_bridge/ai_guide.md`，以后加功能只改这一个文件。

提供的工具：`get_usage_guide`、`generate_image`（提交并等结果，支持参考图、`edits` 多轮修图、`provider`）、`submit_image_job`、`wait_job`、`get_job`、`list_jobs`、`bridge_status`、`retry_job`、`cancel_job`。

## 6. 测试

```powershell
python -m pytest -q tests               # 不需要浏览器，模拟插件跑完整流程（已自动包含进度条、多站点隔离、额度解析与官方下载捕获测试）
node tests/download_capture.test.js     # 也可单独校验官方下载按钮三路捕获与域名/MIME 白名单逻辑
```

## 7. 示例

- `examples/minimal.py`：单张图最小接入
- `examples/batch_prompts.py`：一个文件夹的 .txt/.md 提示词批量生图；同名图片（chair.txt + chair.jpg）自动当参考图

需要裁切、压缩、上传等后续步骤，由各自的工作流在拿到 `result_paths` 后自己处理，工具本身保持通用。

## 更新记录

- **2.0.0**（审查修复）：① 参考图按文件内容校验，只接受 png/jpg/webp/gif，防止把密钥等任意文件传到网页；② 多轮修图每轮出图即保存（`/api/runner/partial`），中途失败不丢图，重试用上一轮结果作参考图从下一轮接着做（`completed_step`）；③ 同名输出默认不覆盖，自动另存 `_v2`、`_v3`（`overwrite` / CLI `--overwrite` 可覆盖）；④ 去重键 `dedupe_key`（30 分钟窗口，MCP 自动生成，`allow_duplicate` 可关），MCP 默认只等 4 分钟、超时返回任务 id 让 AI 用 `wait_job` 接着等；⑤ 可选访问口令 `GEMINI_BRIDGE_TOKEN`（请求头 `X-Bridge-Token`，插件面板新增「口令」框，客户端/MCP 读同名环境变量）。
- **1.3.1**：给 AI 调用方的使用说明 `gemini_bridge/ai_guide.md`，通过 MCP `instructions` + `get_usage_guide` 工具 + `bridge://guide` 资源、HTTP `GET /api/guide`、CLI `guide` 提供，附当前状态。
- **1.3.0**：多轮修图（任务字段 `edits` / CLI `-e`，每轮结果 `名字_e1…`，`result_steps`）；远程选择器自动更新（GitHub `selectors/<站点>.json`，启动时及每 6 小时拉取，`selectors --update`，支持只读 token，本机覆盖优先）；连续 2 次页面元素类失败自动诊断并给出改版预警；MCP 接口 `python -m gemini_bridge mcp`（8 个工具，兼容 mcp 1.x / 2.x）。多轮任务的掉线回收时间按轮数放宽。
- **1.2.1**：ChatGPT 默认改用普通对话（Gemini 仍默认临时对话），任务可用 `temporary_chat` 或 CLI `--temp/--no-temp` 覆盖；页面停在 ChatGPT 临时聊天地址时，普通任务会先跳回普通首页。
- **1.2.0**：适配 2026-12-08 上线的 Nano Banana 3 新版 Gemini 生图界面（仅 Gemini，ChatGPT 不受影响）。一次多张图（免费最多 4 张、Pro/Ultra 10 张）逐张取回，按 `名字.png / 名字_2.png …` 保存；等图改为「生成结束 + 图片占位消失 + 图片集合 3 秒不变」（占位残留超 25 秒按完成处理）。Gemini 取图一律先点这张图自己的「下载完整尺寸」（多图并排时只在该图容器内找，找不到再试图片「更多」菜单里的下载），保证透明背景拿到带透明通道的 PNG，之后才退回 `=s0` / 页面图。开任务和取图前自动关闭误开的全屏编辑器/灯箱。保存日志标注「含透明通道」。诊断新增逐图下载按钮检测（`hints.response_images`、`perImageDownload`）和遮挡检测（`overlay`）。新增可热覆盖的选择器键：`imageLoading`、`imageMoreButton`、`overlay`、`overlayCloseButton`、`downloadMenuText`。
- **1.1.0**：支持多账号多窗口并发执行不重复派发：服务端与扩展引入标签页级 `worker_id`，按窗口隔离 `quota` 限额暂停与 `challenge` 验证暂停（单账号触限不影响其他账号继续消化队列），`status` 新增在线并发窗口统计、HUD 标题栏新增 `N并发` 徽章、`pause/resume` 支持 `-w <worker_id>`；`background.js` 升级为 FIFO 下载捕获槽队列并监听标签页关闭自动释放，同浏览器 Profile 下多窗口并发出图也不会互相顶掉或串图。
- **1.0.0**：正式发布 1.0 稳定版。HUD 面板新增「清空日志」按钮（清空面板日志、未上报缓冲与 `sessionStorage` 缓存并重新记录，递增 `logEpoch` 防止在途失败回填）；将 `download_capture.test.js` 纳入 `pytest` 统一回归测试；整合多站点适配（Gemini 默认 / ChatGPT 可选）、实时任务进度条、官方满血原图三路捕获（兼容 `blob:null` 沙箱下载与落盘自动清理）及 SPA 新对话稳定切换，完成真实业务工作流（`Banner更新`）端到端实测验收。
- **0.4.2**：修复 Gemini 切新对话时误点 `<gem-nav-list-item>` 外层容器导致整页刷新并丢失浏览器 `userActivation` 激活态的问题（优先命中内部 `<a>`/`<button>` 并增加首页入口 SPA 兜底），避免第 2 张起官方 `blob:null` 沙箱下载被 Chrome 静默拦截。
- **0.4.1**：修复官方下载按钮取图漏捕获问题（兼容 `blob:` 子域名、`data:application/octet-stream`、`ggpht.com`/`googleapis.com` 与延迟填充的 `finalUrl`/`filename`/`mime`，增加 `onChanged` + `downloads.search` 兜底轮询防止 MV3 Service Worker 休眠，点击前等待下载按钮可用）；HUD 面板与服务端新增当前批次实时任务进度条（显示总任务数、已完成数、失败数与百分比，刷新后自动恢复）。
- **0.4.0**：支持多站点适配（默认仍为 **Gemini**，新增可选 **ChatGPT** `provider="chatgpt"`）：扩展拆分为通用执行引擎 + 站点适配器（`providers/gemini.js`、`providers/chatgpt.js`），按站点隔离队列领取、限额暂停、选择器热更新（`selectors.chatgpt.json`）、日志与诊断；ChatGPT 适配渐进式高清图等待、ProseMirror 输入、自动开启「创建图片」工具及 Cloudflare/登录验证自动暂停保护。
- **0.3.3**：临时对话改为「先到空白新对话页 → 等临时对话按钮 → 点里面的 button（不再误点外层 div）」，点新对话没变空白或按钮没出现时整页跳到 `/app` 重来（最多 3 次）；点临时对话前记下 `temp_clicked`，刷新后不会重复点。官方下载取图：blob 地址会被 Gemini 立刻作废，改为让 Chrome 下载落盘，本地服务按路径读取并删除临时文件；保存日志附带宽高与大小。
- **0.3.2**：每个任务独立临时对话不怕整页刷新：面板日志和未上传日志存在标签页 sessionStorage，刷新后自动接上；开对话前把任务记下，刷新后凭 `/api/runner/resume/{id}` 续做同一个任务（不重新领、不等锁超时）；若在出图阶段意外刷新，任务以 `interrupted` 退回队列且不计失败次数。

- **0.3.1**：根据真实页面诊断修正：页面图是 blob 预览图（1126×928）时，改为优先用「下载完整尺寸」按钮取原图，失败再退回预览图；临时对话按钮最多等 8 秒（只在空白新对话页出现），点击前后状态写进日志；诊断在对话页不再把临时对话按钮算作必需项；上传按钮选择器排除「灯箱」误匹配。

- **0.3.0**：面板「诊断」一键自检；选择器热更新（`selectors.json`）；MutationObserver 等图 + 官方下载按钮兜底取原图；额度恢复时间精确暂停；日志与失败现场落盘。插件新增 `downloads` 权限（用于截住下载按钮的地址）。
- **0.2.0**：改为通用插件，去掉裁切/转码/固定尺寸，参考图可选。
- **0.1.0**：首版。
