# AI 新闻服务（DeepSeek + RSS + 飞书）

源码属于 RSS 项目，独立部署为 Cloudflare Worker `ai-news-service`；不依赖 Coze。
采集与推送均在 Cloudflare 运行，GitHub 仅保存源码和执行测试。前端仍属于 `ai-news-assistant` 项目。Cloudflare Durable Object 保存当日日报、限流计数和推送状态，30 天后清理。

## 本地运行

Node.js 22 或更新版本：

```sh
npm ci
npm test
npm run check
npm run dev
```

真实模型联调：在当前目录创建被 Git 忽略的 `.dev.vars`，配置 `DEEPSEEK_API_KEY`、`ADMIN_TOKEN`；需要真实发送时再加 `FEISHU_WEBHOOK`。不要把这些值写到前端或提交 Git。
前端本地设置 `REACT_APP_API_BASE_URL=http://localhost:8787`。

## 采集与定时任务

- 北京时间 **11:30**：`30 3 * * *`，启动 `FeedCollector` 分步采集 AIbase 中文新闻。
- 北京时间 **12:00**：`0 4 * * *`，保留原日报生成与飞书推送机制。
- 新 RSS：`https://ai-news-service.sky1342866713.workers.dev/feed.xml`。服务内部通过 `FEEDS` 绑定读取，无需请求 GitHub。
- 每篇采集保存进度，间隔约1.5秒；连续请求或解析失败最多尝试3次，整个采集最多25分钟。失败保留上次成功快照及错误记录；确认窗口内无文章时发布新的空 RSS。
- 上游返回 HTTP 200 但缺少标题或正文时，记录页面标题和长度；下一次重试同一文章时添加唯一刷新参数和 `Cache-Control: no-cache`，避免一直命中空页面缓存。仍执行相同的正文、发布时间校验与最多3次限制，不跳过失败文章，也不使用页面分析摘要替代全文。
- 原 GitHub 定时采集停用，`scraper.yml` 仅保留手动入口，旧 Pages RSS 不再每日更新。
- 12:00 推送时间保持不变；此迁移没有新增午后自动补发计划。

## 五个公众号 RSS 联调

已加入机器之心、量子位、新智元、PaperWeekly、夕小瑶科技说的固定公开 RSS 地址，配置见 `src/wechat-feeds.js`。
使用 `WECHAT_RSS_ENABLED=true` 启用；未设置时保持 AIbase 单源行为。本次仅完成本地试验，生产配置尚未启用此开关。

- AIbase 保持最近 **24 小时**；公众号保留最近 **72 小时**，始终使用原始发布时间。
- 启用后，日报首次生成时读取当前 AIbase 快照和5个公众号RSS，合并正文后一次交给 `deepseek-flash` 横向筛选，不按来源分开生成日报。现有11:30采集仍负责AIbase，公众号RSS在生成时读取；普通追问最多复用5分钟的合并缓存。
- 微信只读取 `content:encoded` 正文，使用HTML解析器去除脚本、样式并保留段落和实体文本；缺少全文的条目记录异常，不用简介冒充全文。
- `fetchedAt` 记录本次读取时间，`published` 记录文章发布时间；不要求公众号提供 `lastBuildDate`，也不把公众号数日未发文等同于网络故障。
- 去除微信链接跟踪参数，以公众号、消息ID和子文章序号生成稳定ID；AIbase保留原数字ID。先去除同一原文重复，再由模型的 `event_id` 进行跨来源同事件去重。它只去重本次日报，不保证跨日重复报道一定被排除。
- 结果增加来源和北京时间发布时间。源状态保存在私有 `generation.sources`；公共 `/feed.xml` 仍只提供AIbase快照，没有新增公众号全文再分发接口。
- 各源失败独立记录，成功来源仍可使用。AIbase快照仍须满足原有新鲜度校验；不会把失败的AIbase旧快照混入日报。所有来源失败，或没有文章但存在来源异常时明确报错，避免误报无新闻。
- 多源合并后的应用输入上限为50万字符（包含元数据，非精确token计数），超过上限明确失败，不截断全文；多源生成最多输出16,000 tokens，超时120秒。依据当前 [Flash官方上下文说明](https://api-docs.deepseek.com/quick_start/pricing/)，本次18.7万字符可在单次调用中处理；模型限制变化时应复核。
- 切换来源集合会使当日旧日报缓存失效，但保留投递历史；已经发送的日报不会因切换而自动重发。

本地真实数据试验（在worker目录执行，结果默认保存到系统临时目录，不写生产状态、不发送飞书）：

```sh
node --env-file=.dev.vars scripts/preview-sources.mjs
node --env-file=.dev.vars scripts/preview-sources.mjs --model
```

可用 `PREVIEW_OUTPUT_DIR` 指定本地报告目录。第二条命令真实调用一次模型，使用本地已有密钥；输出包含输入、来源统计、原始JSON和组装日报，不应提交原始全文或密钥。

2026-12-04北京时间17:53的实测：AIbase 16篇、机器之心7篇、量子位12篇、新智元9篇、PaperWeekly 4篇、夕小瑶科技说3篇，共51篇、187,044字符；一次Flash调用约9.2秒，生成7条，JSON解析错误、无效条目和缺失判断均为0。摘要长度软警告仍按原规则保留。64项测试及Worker打包检查通过；单次本地联调不等同于生产定时验收。

## 接口

| 方法/路径 | 行为 |
| --- | --- |
| GET /feed.xml | 返回最后一次完整成功采集的 RSS 全文 |
| POST /api/admin/collect | 启动一次后台采集，返回202；并发调用复用正在运行的任务 |
| GET /api/admin/collection-status | 查询采集进度、错误和已发布 RSS 时间 |
| GET /health | 健康与配置存在性，不代表模型鉴权已通过 |
| POST /api/chat | `{message, history:[{role:"user"或"assistant",content}]}`，返回 `{content}`；普通对话不发送飞书 |
| GET /api/digests/today | 获取已生成的当日日报，不触发模型 |
| POST /api/admin/preview | 生成/读取当日日报，不发送飞书 |
| POST /api/admin/send | 生成/读取日报并发送飞书；同日已成功发送则不重复发送 |
| GET /api/admin/status | 查看当日日报、推送状态及 generation 生成诊断（含原始模型 JSON、跳过原因） |

`/api/admin/*` 要求 `Authorization: Bearer <ADMIN_TOKEN>`，仅后端运维使用。
公开对话按 IP 每小时最多 10 次，并设置每天总共 200 次的默认预算限制（含失败请求）；可通过 `DAILY_CHAT_LIMIT` 调整。
CORS 允许列表仅是浏览器来源控制，不是身份认证。

## 部署与切换

1. `npx wrangler login` 后运行 `npm run deploy`，创建服务和 SQLite Durable Object。
2. 用 `npx wrangler secret put DEEPSEEK_API_KEY`、`FEISHU_WEBHOOK`、`ADMIN_TOKEN` 分别保存密钥。
3. 先测试 `/health`、`/api/admin/preview`、多轮 `/api/chat`，再调用一次 `/api/admin/send` 并核对飞书群卡片。
4. 前端 `REACT_APP_API_BASE_URL` 指向该 Worker 的根地址，再发布前端。
5. 验证新服务后，移除旧 `ai-news-scheduler` 的 Coze Cron，避免两套同时推送。

采集 Cron `30 3 * * *` 为北京时间11:30，推送 Cron `0 4 * * *` 为12:00。首次部署先调用 `/api/admin/collect`，确认 `/api/admin/collection-status` 的 `collection.status` 为 `succeeded`，再验收日报。`RSS_SOURCE=legacy` 加旧 `RSS_URL` 可临时回退外部 RSS；默认 `cloudflare` 使用内部绑定，首次采集完成前会明确返回未就绪。

## 处理约束

- 筛选提示词保存在 `src/digest-prompt.txt`，作为稳定的 system 前缀；新闻全文和北京时间放在 user 消息中，有利于自动上下文缓存。
- RSS 优先读 `content:encoded`，不截断全文；最近 24 小时过滤、去重。采集兼容 AIbase 旧版 `.articleContent` 和新版 `.v2-article-content` 正文，以及中文日期和 `YYYY-MM-DD HH:mm:ss` 日期格式（北京时间）。
- RSS 无效、超出 36 小时未更新、网络失败、模型失败不会伪装成“没有新闻”。
- AIbase默认单源模式：日报生成前必须确认当天采集已经成功，且读取的快照属于当天这次成功采集。只有成功采集后确实没有近24小时新闻，才返回两项无新闻提示；采集失败或仍在运行时暂停生成，记录失败。多源模式的独立来源失败处理见上节。公开 RSS 和普通追问仍可读取满足新鲜度要求的最后一次成功快照。
- 日报首次生成后当天复用，不会随追问重新生成。若历史缓存误用了前一天的快照，恢复采集后可通过预览重新生成；发送历史仍保留，不自动补发。内容准确性仍需人工抽查。
- 飞书使用 `{msg_type:"interactive", card:卡片对象}`，不是 Coze 插件使用的序列化 `content` 参数。
- 发送前写入状态；成功写 `sent`。响应失败、超时或进程中断标记/保留 `unknown` 或 `sending`，不自动重发。先检查群消息，再由管理员处理存储状态。无法保证跨第三方网络的严格 exactly-once。
- 飞书发送无自动重试或管理员强制重发按钮，以避免不确定响应产生重复消息。
- `.dev.vars` 和生产 Secrets 各自独立，生产密钥无需打包进代码。

## 验证

`npm test` 覆盖 RSS 全文与时间过滤、模型异常、多轮历史、日报缓存、并发去重、推送不确定状态、飞书业务错误、CORS、管理鉴权和请求限流。
真实模型与真实飞书联调必须单独确认；mock 测试通过不代表生产已部署。

端到端联调（先启动本地 Worker）：

```sh
node --env-file=.dev.vars scripts/smoke.mjs
```

此命令实际调用 DeepSeek，但不发飞书。确认日报后加 `--send` 才发送正式日报。

## 结构化日报生成

模型固定为 `deepseek-flash`，一次输入时间窗口内的全部 RSS 全文（AIbase 24小时，启用公众号时公众号72小时），使用 JSON 输出模式；普通新闻追问仍返回自然语言。

```json
{"items":[{"id":"32200","eligible":true,"score":9.0,"summary":"纯文本摘要","event_id":"具体事件名称"},{"id":"32201","eligible":false}]}
```

- 模型只负责题材判断、评分、摘要和事件分组。程序按 id 从原始 RSS 读取标题和链接，忽略模型自行提供的标题或地址。
- 程序按分数降序；9.5–10 为高优最多 3 条，8.5–小于9.5 为要闻最多 6 条。额外小数向下保留一位，避免跨门槛提分。
- 相同事件分组只保留评分最高的一篇；分组缺失时退回按新闻 id 去重。事件判断仍依赖模型，并非保证所有重复事件都能识别。
- 字段无效、未知 id、空摘要、异常分数等条目跳过，剩余可用新闻正常组装。RSS 原标题明显命中禁止题材的条目单独排除。
- 摘要 80–120 字符为软约束，只记告警，不再导致整份失败；单条摘要超过 600 字符、标题超过 300 字符，或加入后飞书卡片超过 28,000 字节则跳过，避免过大的条目阻断其他新闻。
- 模型返回的合法 JSON 中可跳过异常条目；若 items 数组外层完整、对象边界清晰，可独立解析完整条目并跳过缺引号等损坏记录，不猜测修补字段。外层无法识别、整次输出被截断，或没有任何可用条目且存在无效/遗漏结果时，记录失败而不冒充“无新闻”。只有明确全部不符合条件或 RSS 本身为空，才发送无新闻提示。
- 不再为了格式/字数反复调用模型重写整份日报。RSS 临时连接失败仍最多重试一次。
- 管理状态 `generation` 保留原始模型输出、selectedIds、skipped、filtered、warnings、missingIds；仅管理员可读取，公共日报只返回组装结果。每日对象的数据在 30 天后清理。
