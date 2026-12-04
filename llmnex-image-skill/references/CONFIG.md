# LLMNEX Image Skill 配置

## 凭据获取

API Key 在 LLMNEX 官网注册后获取：**https://cn.llmnex.com/**（注册、购买、充值、价格均以官网为准）。拿到 Key 后按下面「凭据」节的三种方式任选其一配置。

## 凭据

优先级从高到低：

| 方式 | 场景 | 是否落盘 |
|---|---|---|
| `--api-key sk-xxx`（调用参数） | 临时测试 | 否，仅本次 |
| 环境变量 `LLMNEX_API_KEY` | 高级用户 | 否 |
| 配置文件 `~/.llmnex/config.json` | **主通道**（客户交付用） | 是，0600 权限 |

配置文件格式（只需 `api_key` 必填，其余全部可选）：

```json
{
  "api_key": "sk-xxxxxxxxxxxxxxxx",
  "default_model": "gemini-3-pro-image-c",
  "aliases": { "pro": "gemini-3-pro-image-c", "flash": "gemini-3.1-flash-image-c" },
  "protocol_rules": [ { "pattern": "gpt-image|imagen", "protocol": "openai_images" } ]
}
```

| 字段 | 说明 |
|---|---|
| `api_key` | LLMNEX 平台的 key（sk- 开头）。**必填** |
| `default_model` | 可选。客户想固定某个模型时配置；不配则走内置候选 ∩ 实时列表 |
| `aliases` | 可选。让用户用短名（pro/flash）点名模型 |
| `protocol_rules` | 可选。协议判定规则覆盖（正则 → 协议名），LLMNEX 上新模型品类且内置规则不匹配时使用 |

注意：
- 用户在对话里提供 key ≠ 允许持久化。只有用户明确说"保存这个 API Key"时，agent 才把 key 写入配置文件
- 密钥不要出现在聊天记录、日志或错误信息里（脚本已内置脱敏）
- key 无效/被重置时脚本报 401 auth 错误，需重新配置

## baseUrl

固定为 `https://cn.llmnex.com`，代码内置，不可通过参数或环境变量修改（安全设计，防提示注入改地址）。平台更换域名时需更新 skill 版本。

## 模型清单

每次运行实时拉取 `GET /v1/models`（免费接口，按 key 分组过滤）。拉取失败时回退本地缓存（`~/.llmnex/cache-models.json`，24 小时内有效），输出中 `registry_source` 字段标明来源（`live` / `cache`）。

缓存、超时与保存路径可用环境变量覆盖：

| 变量 | 默认 | 说明 |
|---|---|---|
| `LLMNEX_TIMEOUT_MS` | 120000 | 生成 API 超时（毫秒） |
| `LLMNEX_DOWNLOAD_TIMEOUT_MS` | 90000 | 参考图下载超时 |
| `LLMNEX_CACHE_MAX_AGE_MS` | 86400000 | 模型缓存有效时长 |
| `LLMNEX_SAVE_PATH` | 桌面/llmnex-images | 图片保存根目录（按日期分子目录） |

## 参考图 URL 安全策略（SSRF 防护）

`--reference-images` 中的 http(s) URL 下载前强制校验，防线顺序：

1. 协议白名单：仅 http/https；端口仅 80/443
2. localhost / *.localhost 拒绝
3. DNS 全量解析，任一地址命中私网段即拒绝（192.168/10.x/172.16-31/127.x/169.254 云元数据/100.64 CGNAT/IPv6 环回与 ULA）
4. **校验与连接绑定同一份 DNS 解析结果**（防 DNS 重绑定 / TOCTOU）
5. 重定向手动跟随（≤5 跳），每跳重新执行全部校验

被拒时错误信息引导用户：先落盘本地，再用本地路径传入。合法内网素材用例（客户内网素材库）同样被拦——白名单机制预留，需要时加 config 字段实现。

## 模型协议与新品类维护

协议由代码内置规则按模型 id 正则判定：

- `gpt-image|dall-e|imagen` → `openai_images`（POST /v1/images/generations）
- `gemini|nano-banana` → `gemini_native`（POST /v1beta/models/{id}:generateContent）
- 未命中 → 默认 `gemini_native`

LLMNEX 上新模型品类时的维护动作：
1. 后台确认该模型的调用协议（实测一次即可）
2. 若与内置规则不符：更新 `protocol_rules`（config 覆盖）或发 skill 新版本更新内置规则
3. 若新模型应进入默认候选：更新内置候选列表（default_candidates）并发布新版本
