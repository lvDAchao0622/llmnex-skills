# llmnex-skills

[LLMNEX](https://cn.llmnex.com) 平台的 agent 技能合集。每个子目录是一个可独立安装的 skill，安装命令见各 skill 小节（均自动识别 WorkBuddy / Claude Code 等宿主目录）。

## 技能清单

| 技能 | 状态 | 说明 |
|---|---|---|
| [llmnex-image-skill](#llmnex-image-skill) | ✅ 可用 | 图片生成与编辑（Gemini 协议 + OpenAI images 协议自动路由） |
| llmnex-video-skill | 🔜 预留 | 视频生成（待 LLMNEX 平台支持后开发） |

## llmnex-image-skill

图片生成与编辑，Gemini 协议与 OpenAI images 协议按模型自动路由。

### 安装

```bash
# 安装图片生成 skill
npx skills add https://github.com/lvDAchao0622/llmnex-skills -s llmnex-image-skill
```

### 让 AI 帮你装

不想敲命令，把下面这段话直接发给你的 agent（WorkBuddy / Claude Code 等）：

> 把 llmnex-image-skill 装到你自己能读取的 Skills 目录：`npx skills add https://github.com/lvDAchao0622/llmnex-skills -s llmnex-image-skill`。安装完成后，确认 `SKILL.md` 文件存在。

### 配置

唯一必配项：LLMNEX 平台的 API Key（安装后在 agent 对话里说"保存生图 API Key：sk-xxx"即可）。

详细配置项见 [references/CONFIG.md](./llmnex-image-skill/references/CONFIG.md)。

## llmnex-video-skill

待 LLMNEX 平台支持后开发；届时照上方 image-skill 小节的模板复制一节填进来，并同步更新技能清单表格的状态与锚点链接。

## 目录结构

```
llmnex-skills/
├── llmnex-image-skill/     # 图片生成 skill（独立可安装）
│   ├── SKILL.md            # agent 行为说明书
│   ├── scripts/generate.js # 核心 CLI（Node 18+，零依赖）
│   └── references/CONFIG.md
└── (将来) llmnex-video-skill/  # 视频生成 skill，同结构入驻
```

新增 skill 的规矩：一个子目录一个 skill，子目录名 = skill 名 = SKILL.md 的 name 字段，安装命令用 `-s <名字>` 选取；skill 目录保持纯净——只放 SKILL.md 与支持文件（scripts/、references/），给人看的文档一律写在根 README，不进 skill 目录。

## License

MIT
