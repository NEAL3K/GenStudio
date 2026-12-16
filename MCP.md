# GenStudio：给 Agent 用的 MCP 服务器

MCP 注册名为 `genstudio`（旧名 `wavespeed`，已弃用）。

`mcp.js` 是一个 stdio MCP 服务器，零依赖。它调用本机客户端（`server.js`，http://127.0.0.1:7860）的接口；客户端没开时会自动在后台启动。

客户端接了两个平台：**WaveSpeed**（`wavespeed/...` 模型）和 **SpicyAPI**（`spicy/...` 模型，如 `spicy/seedream/5.5`、`spicy/qwen-image/3.0`、`spicy/minimax/h3-image`）。用哪个平台由 `family` 前缀决定，`list_models` 会列出全部。

两个平台的模型目录都是在线拉取的（每 6 小时刷新，网页上可手动刷新；断网时用 `outputs/.cache/` 里的缓存）：
- WaveSpeed：`/api/v3/models`，需要 WaveSpeed Key，只取文生图和图生图。同一模型的文生图版和编辑版合成一个 family，例如 `wavespeed/bytedance/seedream-v5.5`、`wavespeed/google/nano-banana-pro`。没有 Key 时只显示 Seedream 5.5。
- SpicyAPI：公开目录，不需要 Key。
- 旧的 `wavespeed/seedream-v5.5` 会自动对应到 `wavespeed/bytedance/seedream-v5.5`。

## API Key

Key 只放在项目根目录的 `.env` 里（格式见 `.env.example`），也可以在网页的设置里填，会写回同一个 `.env`：

```
WAVESPEED_API_KEY=...
SPICY_API_KEY=...
```

- 由 `server.js` 在每次请求时读取 `.env`，改完不用重启。
- agent 和 MCP 都不接触 key：工具里没有 key 参数，注册 MCP 时也不用配 key 的环境变量，agent 不需要也不应该自己保存 key。
- 只填了一个平台的 key 时，另一个平台的模型会报"请先在设置里填写 … API Key"，其余照常使用。
- `.env` 以 `.` 开头，Finder 默认隐藏，按 `Cmd + Shift + .` 显示。

## 工具

| 工具 | 作用 |
| --- | --- |
| `get_guide` | 读取生图工作流 `UseGuide.md`，没有时读 `UseGuide.example.md`（每次调用现读文件，改完即生效，不用重启）。skill 只让模型先调这个 |
| `list_models` | 列出模型及其 `family` |
| `get_model_params` | 某个模型的参数、取值、价格 |
| `generate_image` | 生成（文生图 / 带参考图编辑），默认等完成，返回本地图片路径。**会产生费用** |
| `get_task` | 查询任务状态 |
| `list_history` | 最近生成的图片 |

| `get_page_state` | 读取网页上当前的模型、提示词、参数、参考图（含本地路径）和全部人物预设 |
| `update_page` | 修改网页上的提示词（替换 / 追加）、模型、参数、参考图（替换 / 追加 / 按序号移除）。不会自动生成 |
| `apply_preset` | 使用预设：文字和图片分开选。默认只插入文字（单独成段）；`images: [1, 2]` 只把预设里的第 1、2 张图加入参考图；`text: false` 只加图 |
| `save_preset` / `delete_preset` | 新建、修改、改名、换类别、删除预设；`images` / `add_images` / `remove_images` 管理预设图片 |
| `style_draw` / `style_record` / `style_feedback` / `style_list` | 发型、服装的 explore–exploit 轮换记录（`style-bandit.js`，数据在 `style_memory.json`）。机器决定探索还是沿用、沿用哪一款，新款由模型设计；没按抽取结果用时 `style_record` 必须填 `override_reason`；用法见 `UseGuide.md` |

| `library_overview` / `library_pick` / `library_search` / `library_get` / `library_favorite` | 素材库（见下方「素材库」）：查看分类；从素材池随机抽 10–20 张挑款式；按关键词 / 分类 / 视角找图；取定下来那几张的原图 `path`（当 `reference_images`）；收藏 |

预设分 11 类（`category`）：`character` 人物、`hair` 发型、`outfit` 服装、`underwear` 内衣、`legwear` 袜子鞋履、`accessory` 配饰、`makeup` 妆容美甲、`pose` 动作表情、`scene` 场景、`camera` 镜头构图、`style` 风格光线。同一个属性只写在一类里，例如发型不写进人物。没有类别的旧预设会自动归到"人物"。

预设可以带参考图（例如人物的核心参考图），每张图可以写说明（`image_notes`，网页预设管理里点缩略图编辑；从生成记录加的图默认填生成提示词），agent 按说明而不是序号挑图。图片会复制一份存进 `uploads/`，删掉历史记录也不影响预设。网页上点预设名只插入文字，点旁边的缩略图只加那一张图。

`reference_images` 可以填本地图片的绝对路径，或 `outputs/` 里的文件名。通过 MCP 提交的任务也会出现在网页的任务列表里。

网页每秒和客户端同步一次：agent 的修改会在 1 秒内显示在网页上，并弹出提示"Agent 修改了：…"。网页没打开时，修改会排队，下次打开网页时生效。

## 素材库

网页左侧「参考图」右上角（或页面顶部）的 **📚 素材库**，从原 ComfyUI 节点 Goohai-ImageLibrary 提取而来（`library.js`，零依赖）：

- 四类：服装（含中文关键词）、姿势（线稿人偶，同一姿势 5 个视角）、发型、人像；分类、小分类、搜索、姿势视角筛选、收藏、随机排序、🎲 随机一张、⚙ 随机包含的分类。
- 卡片悬停「＋ 参考图」直接加入参考图（复制一份到 `uploads/`，按内容去重）；「描述」把服装关键词 / 动作名插入提示词；预览里「＋ 参考图和描述」会插入一段「参考第 N 张图的服装：…」。双击卡片也能加图。快捷键：←/→ 切换、Enter 加图、F 收藏、R 随机、/ 搜索、Esc 关预览。
- 图库目录：默认 `素材库/models/GHIL`（由 `GHIL.7z` 解压得到），可用环境变量 `GHIL_DIR` 改到别处。
- 自定义素材：放进 `GHIL/自定义/<服装|姿势|发型|人像>/<分类>/[小分类/]图片`，文件名按第一个 `-` 分成「标题-描述」，描述会作为提示词。加完图点素材库里的「刷新」。自定义图的缩略图用 macOS `sips` 按需生成到 `GHIL/自定义/thumbs/`（原节点生成的 .webp 缩略图也能直接用）。
- 和造型记录联动：`style_record` 可以填 `library`（引用素材图）和 `covers`（这张图带出的部位），以后沿用这一款时 `style_draw` 直接给出素材路径，被带出的部位返回 `covered`；`library_pick` 填 `character` 会跳过这个角色用过的素材，`library_search` 填 `character` 会标出用过哪些（`unused_only` 只看没用过的）。造型记录页里素材缩略图带蓝框，点击跳到素材库。规则见 `UseGuide.md`「素材库」一节。
- 给 agent 的接口为省上下文只返回精简条目（id、分类、关键词、小缩略图路径），原图路径要用 `library_get` 单独取。素材池：`daily` 常服（春 / 夏 / 秋 / 冬装，可按 `season` 缩小）、`sexy` 性感向（内衣、派对、泳装、性感）、`underwear` 内衣、`hair` 发型。
- agent 能看到的分类在 ⚙ 里单独设置（默认隐藏汉服、结婚登记、男士发型），和网页的随机分类互不影响；隐藏的分类 agent 的概览、搜索、抽取都看不到。
- 收藏、「随机包含的分类」和 agent 可见分类保存在 `library_state.json`，第一次运行时从原节点的 `favorites.json`、`random_categories.json` 导入，ID 与原节点一致。

## 修改之后

- 改了 `mcp.js`：**不用重新注册**，新开一个 agent 会话（或重启 agent 软件）就会用上新版本。
- 改了 `server.js` 或 `public/index.html`：重启客户端（常驻运行时执行 `launchctl kickstart -k gui/$(id -u)/com.genstudio.server`；手动运行时关掉 `start.command` 窗口再双击打开），再刷新网页。
- 只有 `mcp.js` 的路径变了，才需要重新注册。

## 运行方式（Mac 服务器）

- 客户端监听 `0.0.0.0:7860`，局域网内其他电脑（如 Windows）用 `http://<Mac 的局域网 IP>:7860` 访问。只想本机访问时设环境变量 `HOST=127.0.0.1`。
- 常驻运行：由模板 `com.genstudio.server.example.plist` 生成（开机登录自启、崩溃自动重启、运行时防止睡眠，日志写入 `server.log`）。在 GenStudio 目录执行：

  ```bash
  sed -e "s|__NODE__|$(command -v node)|" -e "s|__DIR__|$PWD|g" com.genstudio.server.example.plist > ~/Library/LaunchAgents/com.genstudio.server.plist
  launchctl load ~/Library/LaunchAgents/com.genstudio.server.plist
  ```

  升级 node 后重新执行一遍（先 `launchctl unload`）。

  停止：`launchctl unload ~/Library/LaunchAgents/com.genstudio.server.plist`
- 手动运行：双击 `start.command`。
- 客户端没有登录验证，不要在路由器上把 7860 端口开放到公网；外网访问用 Tailscale。

## 注册

MCP 是 stdio 方式，只能在运行客户端的 Mac 上给 agent 使用（返回的图片路径和读取的参考图都是 Mac 本地文件）。

**Claude Code**（在 GenStudio 目录的终端里运行一次）：

```bash
claude mcp add genstudio --scope user -- "$(command -v node)" "$PWD/mcp.js"
```

**Codex**（同样在 GenStudio 目录运行）：

```bash
codex mcp add genstudio -- "$(command -v node)" "$PWD/mcp.js"
```

**Claude Desktop / Cursor 等**（加到它们的 MCP 配置 JSON 里）：

```json
{
  "mcpServers": {
    "genstudio": {
      "command": "/node 的绝对路径（终端里 command -v node 查看）",
      "args": ["/GenStudio 目录的绝对路径/mcp.js"]
    }
  }
}
```

端口不是 7860 时，加 `"env": { "PORT": "端口号" }`。node 用绝对路径，是因为 nvm 装的 node 不在 GUI 程序的 PATH 里；升级 node 版本后要同步改路径。

