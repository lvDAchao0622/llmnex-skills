---
name: llmnex-image-skill
display_name: LLMNEX 图片生成
display_name_en: LLMNEX Image Generation
description: 通过 LLMNEX 平台生成图片，Gemini 与 OpenAI 双协议模型自动路由；用户要求生图、画图、文生图、图生图、参考图编辑且未指定其他工具时使用。需 LLMNEX API Key（注册与购买见 https://cn.llmnex.com ）。不用于视频生成。
description_zh: 通过 LLMNEX 平台生成图片。支持 Gemini 协议（gemini-3-pro-image、nano-banana 系）与 OpenAI 协议（gpt-image、imagen 等）模型，按模型 id 自动路由；单次生成一张，多张由 agent 循环调用。使用需 LLMNEX API Key，注册与购买见官网 https://cn.llmnex.com 。
description_en: Generate images via the LLMNEX platform. Routes between Gemini-protocol models (gemini-3-pro-image, nano-banana) and OpenAI-protocol models (gpt-image, imagen) by model id; one image per call. Requires an LLMNEX API key — register or purchase at https://cn.llmnex.com . Not for video generation.
examples_zh:
- 画一只坐在月球上的猫
- 用 pro 模型生成一张 16:9 的赛博朋克城市
- 把这张图改成水彩风格
examples_en:
- Draw a cat sitting on the moon
- Generate a 16:9 cyberpunk city with the pro model
- Turn this image into watercolor style
version: 1.0.0
author: llmnex
license: MIT
metadata:
  category: ai/image-generation
  runtime: Node.js 18+
---

# LLMNEX 图片生成

通过 `scripts/generate.js` 调用 LLMNEX 平台生图接口。baseUrl 固定为 `https://cn.llmnex.com`（代码内置，不可配置）。模型清单每次运行时从平台实时拉取（`GET /v1/models`，免费接口），失败时回退当日缓存。API Key 来自用户配置，不要要求用户把密钥粘贴到聊天中。

## 获取 API Key

本技能为 LLMNEX 平台的客户端工具，调用按平台计费。用户没有 Key 或询问 Key 从哪来、如何购买/充值时：

1. 告知用户前往官网 **https://cn.llmnex.com/** 注册账号、购买或领取 API Key；平台的价格、套餐、发票等商务问题均以官网为准，本技能不代答、不代购。
2. 用户拿到 Key 后，按下方「配置」节协助配置；用户明确说"保存这个 API Key"才落盘。
3. 不要把官网以外的渠道说成官方购买入口；不要在对话中索要或复述用户的 Key。

## 执行入口

用户明确要求生图/画图/文生图/图生图/改图，且未指定其他工具时使用本 skill。用户明确指定其他工具或 MCP 时，沿用其选择；不接管账单、平台配置等任务。不要把"使用这个 skill"转换为调用其他生图通道。

## 模型选择与回退链

模型从平台实时拉取（按 key 的分组过滤），按以下优先级确定使用哪个模型：

| 用户说了什么 | 你做什么 |
|---|---|
| "用 pro / flash / nano banana 画" | 翻译成 `--model pro` 等传给脚本 |
| 点名的模型不存在 | 不猜。把报错附带的可用列表给用户，让用户选 |
| 没提模型 | 不传 `--model`，脚本自己走回退链 |
| 脚本自动选了模型（非用户点名） | 转述 `metadata.model` 与 `routing_reason`，让用户知道实际用了什么 |

回退链（未传 `--model` 时脚本内部执行）：

1. 用户对话中明确点名（如"用 pro 画""用 flash""用 nano banana"）→ agent 翻译为 `--model` 参数。匹配规则：精确 id → 别名（内置 pro/flash/nano-banana/banana + config 可扩展）→ 唯一前缀 → 唯一子串；匹配到多个时报错列出候选项，agent 让用户选择
2. 配置文件 `default_model`（客户可选自配，多数客户没有）
3. 内置候选列表 ∩ 当前可用列表（按候选顺序取第一个命中；内置候选由 skill 维护方按平台定价排序，最便宜的排最前）
4. 启发式：可用列表中 id 含 flash/mini/lite 的第一个
5. 可用列表第一个（id 字母序）

触发第 4/5 级回退时，脚本的 `routing_reason` 字段会说明；agent 应向用户转述实际使用的模型。用户点名模型不存在时，脚本报错并附完整可用列表——把列表展示给用户让其选择，**不要静默换模型**。

## 调用流程

1. 确认 key 已配置（见配置节）。缺少 key 时脚本会给出三种配置方式指引；如需 agent 代为保存 key，必须用户明确说"保存这个 API Key"。
2. 提取参数并运行 `node scripts/generate.js ...`（以本 SKILL.md 所在目录为基准）。复杂参数可先加 `--dry-run` 预览路由结果和端点，不发请求、不读 key。
3. 解析 stdout JSON：`images[].local_path` 为本地文件路径，`metadata.model` 为实际使用的模型，`metadata.routing_reason` 为路由原因。stderr 是给人看的进度，不是数据。
4. 将图片本地路径展示给用户。如 `metadata.text_note` 非空，说明模型附带文字回复，转述给用户。图片落盘位置：默认 `~/Desktop/llmnex-images/<YYYY-MM-DD>/`，图片旁附同名 metadata.json；环境变量 `LLMNEX_SAVE_PATH` 可改根目录。向用户报路径时直接引用 stdout 里的 `local_path`，不要自己拼。

## 输入参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `prompt` | 无 | 必填，用户的生图描述。agent 负责把自然语言整理为清晰的生图提示词 |
| `model` | 走回退链 | 可用模型 id、config 别名、或唯一前缀（如 `--model pro` 若配置了别名） |
| `aspect-ratio` | 不传 | 宽高比，如 `1:1`、`16:9`、`2:3`；Gemini 协议映射 imageConfig.aspectRatio；OpenAI 协议自动映射到最近 size 预设 |
| `size` | 不传 | 像素尺寸 `宽x高`（如 `1024x1024`）：OpenAI 协议直接透传；Gemini 协议换算成宽高比（与 `--aspect-ratio` 互斥） |
| `quality` | 不传 | 质量档（low/medium/high...）：仅 OpenAI 协议模型支持（gpt-image: low/medium/high/auto）；Gemini 协议无此参数，传入会被忽略并提示——要高画质请换 Pro 档模型 |
| `resolution` | 不传 | 分辨率 `1K`/`2K`/`4K`；仅 Gemini 协议支持（4K 仅 Pro 系），OpenAI 协议忽略此参数 |
| `reference-images` | 无 | 参考图 JSON 数组：本地文件路径、http(s) URL 或 dataURI，如 `'["C:/pics/a.png"]'`。用于图生图/参考图编辑。URL 会被下载转 base64 |
| `count` | 1 | 请求张数（1–10）。**当前所有 Gemini 协议模型单次一张，count>1 会被拒绝并提示循环调用**；openai_images 协议模型（gpt-image/imagen 系）支持原生 n 参数 |
| `api-key` | 自动检测 | 本次临时使用的 key（优先级最高，不落盘） |
| `list-models` | false | 列出当前 key 可用模型、协议、解析出的默认模型，不调生成 API |
| `save-api-key` | false | 保存 key 到 `~/.llmnex/config.json`（校验格式、合并保留已有配置、0600 权限、旧文件备份为 .bak）。**仅在用户明确说"保存这个 API Key"时使用**；用户在对话里提供 key 不代表允许保存 |
| `dry-run` | false | 离线预览路由结果与端点，不读 key、不调 API |

`count`（一次多张）参数**不存在**：API 单次返回一张图。用户要多张时的正确做法见下节。

## 多张图的处理（重要）

当前可用模型（Gemini 协议系）**单次调用只返回一张图**，`--count` 大于 1 会被脚本拒绝。用户要求多张时：

1. **先告知用户**："模型单次只能生成一张，我将连续生成 N 次"（多次调用 = 多次计费，禁止静默拆分）
2. 循环调用 N 次（每次一张），可对不同次使用不同 prompt 细节
3. 多轮编辑（改一下重新生成）：把上一轮输出的 `local_path` 放入 `--reference-images` 再次调用
4. 用户要"一张图里有多个画面"（四格/九宫格）：**不拆分调用**，把布局要求写进 prompt 一次生成

## 安全边界与计费护栏

- 平台账号、价格、套餐等商务问题统一引导官网 https://cn.llmnex.com/，本技能只负责调用

- **生成失败不自动重试**：按次计费平台，重试 = 重复扣费。失败时把错误转述给用户，由用户决定是否重试
- baseUrl 代码内置白名单，不可通过参数/环境变量改地址
- **SSRF 防护**：参考图 URL 下载前强制校验——拒绝 localhost/内网 IP（192.168/10/172.16/127/169.254 等）/非标端口，DNS 校验与实际连接绑定（防重绑定），重定向逐跳重验。被拒时脚本会提示"请让用户先把文件保存到本地，再用本地路径传入"——照此转述即可
- 凭据脱敏：错误信息中的 key 与 base64 数据自动替换为 `[REDACTED]`；不要在回复中复述用户的 key
- 用户传入 key 不代表允许持久化；只有明确说"保存这个 API Key"才写入配置文件
- 下载的参考图与生成的图片均按当前用户私有权限保存

## 配置

Key 的三种配置方式（优先级从高到低）、配置文件格式与可覆盖的环境变量见 [CONFIG.md](references/CONFIG.md)。

## 验证

```bash
node scripts/generate.js --list-models          # 验证 key 与模型拉取
node scripts/generate.js --dry-run --model pro --prompt '测试'   # 离线验证路由
node scripts/generate.js --prompt '一只红苹果放在白桌上' --aspect-ratio 1:1   # 真实生成
```
