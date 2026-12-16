---
name: genstudio-image
description: GenStudio 生图工作流（WaveSpeed + SpicyAPI，通过 genstudio MCP 出图）。用户要生图、出图、画某个角色（人物预设里的角色）、换造型 / 换衣服 / 换发型 / 换妆、做套图、局部编辑成图、管理人物 / 造型预设时使用。
---

# GenStudio 生图工作流

开始任何生图相关操作前，先调用 genstudio MCP 的 `get_guide` 工具，读取完整工作流（默认模型与分辨率、参考图选法、提示词写法、造型轮换），并按它执行。每个会话读一次即可。
