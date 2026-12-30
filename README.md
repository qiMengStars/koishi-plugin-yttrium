# koishi-plugin-yttrium

> [!NOTE]
> Pure vibe coding.

基于 `koishi-plugin-iridium` 的 QQ 群聊总结与历史检索插件（Yttrium / 钇）。

## 功能

- **群聊总结**：按话题归类整理群聊记录（包含引用对白、图片、链接和检索标签），支持手动触发和多群错峰定时发送；内置高频模板刷屏过滤与 `@QQ` 昵称解析
- **时间窗口**：手动 `/日报` 默认统计最近 24 小时，支持传入相对时长、中文时长或日期区间；定时任务支持 `auto` / `calendar_day` / `rolling_24h`（可配 `rollingHours`）
- **模型回退**：支持任意 OpenAI 兼容接口、`jsonMode` 自动降级，以及 `llm.fallbacks` 备用端点按序回退
- **输出与归档**：通过 `ctx.puppeteer` 渲染长图（默认发送 WebP，可通过 `render.imageFormat` 切换为 `png`；多页总结默认合并转发发送，可通过 `render.multiPageForward` 关闭；资源内联，渲染失败时不降级为纯文本）；支持导出单页 HTML、上传至群内已有群相册（优先调用 `upload_images_to_qun_album` 批量上传，不支持时自动回退为逐张上传）、本地按容量/天数清理缓存
- **历史检索与原生引用**：
  - `/问`（别名 `/问群`、`/引用`、`/定位`）：统一检索与原生引用入口——支持 `#编号` 零 LLM 原生 QQ 引用、`from:`/`domain:` 等零 LLM 组合检索，以及自然语言多轮查库与原消息引用定位
  - `/搜群`：强制零 LLM 极速组合条件检索（等同 `/问 --fast`）
- **补课与追问**：`/补课` 读取个人游标后的增量消息；群内引用机器人发出的报告/检索消息并 `@机器人` 可继续追问（私聊免 `@`），追问复用统一 Agent 引擎并支持按话题动态预加载锚点与原生 QQ 引用
- **Web 归档面板**：可选只读面板，默认关闭，开启需配置不少于 16 位的访问令牌

## 环境要求

- Node.js `>= 20`
- Koishi `^4.18.0`
- `koishi-plugin-iridium`
- `koishi-plugin-puppeteer` 及系统字体 `Noto Sans CJK SC`（思源黑体）

## 指令

默认权限 `commands.authority: 4`，可通过 `/help yttrium` 或 `/help <指令名>` 查看。

| 指令 | 中文别名 | 短别名 | 说明 |
| :--- | :--- | :--- | :--- |
| `yttrium` | — | `yt` | 父指令，用于在 `/help` 中列出子指令 |
| `yttrium.summary [window]` | `日报` | `yt.sum` | 生成总结（默认近 24h；选项：`-g`、`-d/--duration`、`--to`、`--html`、`--album`、`--force`、`--no-image`） |
| `yttrium.catchup [window]` | `补课` | `yt.catchup` | 个人增量速读（选项：`-g`、`--force`） |
| `yttrium.reports` | `历史日报` | `yt.reports` | 查看已归档日报列表（选项：`-g`、`-n`） |
| `yttrium.export <reportId>` | `导出日报` | `yt.export` | 导出 HTML 或重绘长图（选项：`--html`、`--image`） |
| `yttrium.search <query>` | `搜群` | `yt.search` | 零 LLM 极速组合条件检索（等同 `/问 --fast`；选项：`-g`、`-n`、`--image`、`--forward`、`--text`、`--html`、`--recalled`、`--bot`） |
| `yttrium.ask <question>` | `问`、`问群`、`引用`、`定位` | `yt.ask` | 统一检索、自然语言问答与原生 QQ 引用（选项：`-g`、`-n`、`--fast`、`--image`、`--forward`、`--text`、`--html`、`--recalled`、`--bot`） |

### 总结时长示例

```text
/日报              # 默认最近 24 小时
/日报 6h           # 最近 6 小时
/日报 12小时       # 最近 12 小时
/日报 -d 30分钟    # 最近 30 分钟
/日报 3d           # 最近 3 天
/日报 today        # 当天 00:00 至现在
/日报 yesterday    # 昨天全天
/日报 2026-12-28   # 指定日期
/日报 2026-12-25~2026-12-28
```

## 配置示例

```yaml
llm:
  default:
    baseUrl: https://api.example.com/v1
    apiKey: your-api-key
    model: deepseek-v4.1-flash
  fallbacks:
    - baseUrl: https://backup.example.com/v1
      apiKey: your-backup-key
      model: deepseek-v4.1-flash
schedule:
  enabled: false
  guilds: []
  time: '19:00'
  windowMode: rolling_24h   # auto | calendar_day | rolling_24h
  rollingHours: 24
  staggerMinutes: 3
  uploadAlbum: false
commands:
  authority: 4
  enableChineseAliases: true
  enableShortAliases: true
web:
  enabled: false
```

## 开发

本仓库 `devDependencies` 引用了并排目录 `file:../koishi-plugin-iridium`，本地开发时请将两个仓库放在同一父目录下：

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## 协议

[GPL-3.0](./LICENSE)
