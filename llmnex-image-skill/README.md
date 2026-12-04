# llmnex-image-skill

LLMNEX 平台的 agent 生图技能：一句话安装后，agent 即可通过自然语言生成图片、参考图编辑。

## 特性

- **双协议自动路由**：Gemini 协议（gemini-3-pro-image / flash / nano-banana 系）与 OpenAI images 协议（gpt-image / imagen 系）按模型 id 自动判定，无需配置
- **零配置运行**：baseUrl 内置，模型清单实时拉取（按 key 分组过滤），默认模型自动解析（内置候选 ∩ 可用列表）
- **安全护栏**：SSRF 防护（私网地址/重绑定/重定向逐跳校验）、凭据脱敏、失败不自动重试（按次计费）、不静默换模型/拆分多图
- **产物管理**：原子落盘 + metadata.json 溯源 + stdout 结构化 JSON（agent 友好）

## 安装

```bash
npx skills add <你的发布源>   # npm 包名或 GitHub 仓库
```

安装工具自动识别宿主（WorkBuddy / Claude Code / 通用 agents 目录）并链接。

## 配置

唯一必配项：LLMNEX 平台的 API Key。三种方式任选：

```bash
# 方式一：让 agent 保存（推荐）——在 agent 对话里说：
保存生图 API Key：sk-xxxx

# 方式二：CLI 标准命令
node scripts/generate.js --save-api-key --api-key sk-xxxx

# 方式三：手动写入 ~/.llmnex/config.json
{ "api_key": "sk-xxxx" }
```

可选配置（`~/.llmnex/config.json`）：`default_model`（固定默认模型）、`aliases`（口语短名映射）、`protocol_rules`（协议判定覆盖）——详见 references/CONFIG.md。

## 使用

agent 对话里直接说：

```
画一只橘猫坐在窗台看雨
用 pro 画一张赛博朋克风格的东京街头
把这张图里的苹果换成橘子（附图片路径）
生成 4 张不同姿势的猫（agent 会说明将循环调用 4 次）
```

CLI 直调：

```bash
node scripts/generate.js --prompt "一只红苹果" --aspect-ratio 1:1
node scripts/generate.js --list-models                       # 查看可用模型与默认
node scripts/generate.js --dry-run --model pro --prompt 测试  # 离线预览路由
```

## 参数

| 参数 | 说明 |
|---|---|
| `--prompt` | 生图描述（必填） |
| `--model` | 模型：精确 id / 别名（pro/flash/banana）/ 唯一前缀/子串；缺省走回退链 |
| `--aspect-ratio` | 宽高比（1:1、16:9…）；OpenAI 协议自动映射 size 预设 |
| `--size` | 像素尺寸（1024x1024）；Gemini 协议自动换算宽高比 |
| `--resolution` | 1K/2K/4K（仅 Gemini 协议，4K 仅 Pro 系） |
| `--quality` | 质量档（仅 OpenAI 协议；Gemini 无此参数会明确忽略） |
| `--count` | 请求张数（openai_images 原生支持；Gemini 协议单次一张，多张请循环调用） |
| `--reference-images` | 参考图 JSON 数组：本地路径 / 公网 URL / dataURI |

## 要求

- Node.js ≥ 18
- 网络可达 `https://cn.llmnex.com`
- LLMNEX 平台 API Key

## License

MIT
