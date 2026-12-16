# GenStudio

本地运行的 AI 生图客户端：网页界面 + 给 agent 用的 MCP 服务器，零依赖（只需要 Node.js）。

![主界面：模型、参考图、提示词、预设与历史记录](docs/main.webp)

- 接入 **WaveSpeed** 与 **SpicyAPI** 两个平台，支持文生图和带参考图编辑，模型目录在线拉取
- **人物 / 造型预设**：11 类预设（人物、发型、服装、妆容、场景……），可带参考图，保存历史版本
- **造型轮换**（`style-bandit.js`）：按 explore–exploit 规则决定沿用还是换新发型、服装
- **素材库**：浏览服装 / 姿势 / 发型 / 人像参考图并一键加入参考图（需另行下载图库，见下文）
- **MCP**（`mcp.js`）：Claude Code、Codex、Claude Desktop 等 agent 可以直接读网页状态、套预设、出图

> 接入的是不做内容审查的图像模型，请遵守所在地法律与各平台的使用条款。

## 快速开始

需要 Node.js 18 或更高版本。

```bash
git clone https://github.com/NEAL3K/GenStudio.git
cd GenStudio
cp .env.example .env     # 填入 WAVESPEED_API_KEY / SPICY_API_KEY，也可以之后在网页设置里填
node server.js
```

浏览器打开 http://127.0.0.1:7860 。Mac 上也可以双击 `start.command`（再次双击停止），Windows 双击 `启动.bat`。

只填一个平台的 key 也能用，另一个平台的模型会提示先填 key。

## 素材库（可选）

![素材库：服装 / 姿势 / 发型 / 人像四类参考图，可一键加入参考图](docs/library.webp)

素材库的图片不随本仓库分发，版权归原作者。需要时：

1. 打开 B 站视频 [BV1G74b6BEQF](https://www.bilibili.com/video/BV1G74b6BEQF/)（作者 [孤海FOTO](https://space.bilibili.com/1194488958)），按简介 / 置顶里的资源整合文档下载 GHIL 图库压缩包
2. 解压到 `素材库/models/GHIL/`，得到 `costume/`、`pose/`、`hair/`、`portrait/` 几个目录（不要多套一层 `GHIL`）

也可以放在别处，用环境变量 `GHIL_DIR` 指过去。不需要安装 ComfyUI 或原节点；如果你同时装了原节点（放在 `素材库/custom_nodes/Goohai-ImageLibrary-Comfyui`），第一次运行时会导入它的收藏和随机分类设置。

没有素材库时其他功能照常可用，素材库页面会显示未找到图库。

## 给 agent 用（MCP）

注册方法、全部工具和数据说明见 [MCP.md](MCP.md)。Claude Code 用户在本目录里工作时会自动加载 `.claude/skills/genstudio-image`，它会让模型先调用 `get_guide` 读取生图工作流（见下一节）。

## 定制工作流

agent 怎么出图由工作流文件决定：`get_guide` 优先读 `UseGuide.md`，没有就读仓库自带的 [UseGuide.example.md](UseGuide.example.md)。示例是作者自己的习惯，主要默认设定有：

- **模型**：WaveSpeed 的 Seedream 5.5，分辨率 1.5k
- **画风**：每张图末尾带一句来自 `style` 风格预设的画风描述，画风只在这一句里定
- **人物一致性**：以 `character` 人物预设为准，提示词开头一句身份锁定，配一张人物参考图
- **套图与造型**：发型、服装等按 `style_draw` 的轮换结果沿用或换新

![造型记录：每个部位的款式库、沿用 / 探索新款的概率和最近记录](docs/style-record.webp)

想改成自己的风格：

```bash
cp UseGuide.example.md UseGuide.md
```

然后编辑 `UseGuide.md`。它已在 `.gitignore` 中，改完下次调用 `get_guide` 即生效，不用重启。人物、画风等具体内容放在网页的预设里，工作流只写规则。

## 常驻运行（macOS）

用模板 `com.genstudio.server.example.plist` 生成 LaunchAgent，开机自启、崩溃重启，命令见 [MCP.md](MCP.md)「运行方式」。客户端没有登录验证，不要把 7860 端口开放到公网。

## 本地数据

以下文件由程序运行时生成，已在 `.gitignore` 中排除：

| 路径 | 内容 |
| --- | --- |
| `.env` | API Key |
| `outputs/`、`uploads/` | 生成的图片、上传的参考图 |
| `presets.json`、`preset_history/` | 预设及其历史版本 |
| `style_memory.json` | 造型轮换记录 |
| `library_state.json` | 素材库收藏和分类设置 |

`download-history.js` 可以把 WaveSpeed 云端的历史生成图下载到 `outputs/wavespeed-history/`，用法见文件开头。

## 相关项目与致谢

- **素材库**：`library.js` 参照 孤海FOTO 的 ComfyUI 节点 Goohai-ImageLibrary-Comfyui 的图库格式实现，图库内容来自其整合包
- **[PoseWear 衣姿](https://github.com/atuizz/posewear)**（atuizz，MIT）：姿势 / 服装 / 人像参考库，自带 MCP，可与本项目并排使用；未包含在本仓库中

详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 许可

代码以 [MIT](LICENSE) 协议发布。素材库图片不在本仓库中，版权归原作者，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
