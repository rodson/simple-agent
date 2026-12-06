# 本地个人知识库 Agent（带 RAG）

完全跑在自己电脑上的最小知识库问答 Agent：把 `.md` / `.txt` 放进 `docs/` 导入后，用中文提问；命中资料时附来源片段，资料不足时结合模型自身知识回答。

- **Ollama**：本地模型 + 本地 embedding，数据不出本机
- **Chroma**：本地向量库，数据存在 `./chroma-data/`
- **Node.js**：唯一运行时依赖 `chromadb`；不需要 Docker / Python / 云服务 / API Key
- **流式输出**：思考过程与回答逐字出现，Ctrl+C 可中止
- **可选联网搜索**：默认关闭，开启后由 [Tavily](https://tavily.com) 补充时效性信息

```
docs/*.md|txt ──切块──> Ollama /api/embed ──> Chroma 持久化
                                                  │
用户提问 ──> Ollama /api/embed ──> Chroma 检索 ───┘
                                      │
             检索片段 + 问题 ──> Ollama /api/chat(tools) ──> 带来源的回答
                                      ↑                    │
                                      └── 可换关键词追加检索 ─┘  (Agent 循环)
```

## 快速开始

前置：**Node.js ≥ 22**、[Ollama](https://ollama.com/download) 已安装并运行（`ollama serve`）。

```bash
npm install
npm run models     # 首次约 8–9GB：qwen3.5:9b + bge-m3
npm run chroma     # 另开终端常驻，不要关
npm run ingest     # 先把文档放进 docs/；可重复执行，只处理新增或改过的文件
npm start
```

- 一次性提问：`npm run ask -- "问题"`，stdout 只有回答与来源；加 `--thinking` 时思考过程写 stderr。
- 启动前体检：`npm run doctor`。

## 命令一览

| 命令 | 作用 |
|---|---|
| `npm run chroma` | 启动本地 Chroma 服务（`127.0.0.1:8000`） |
| `npm run models` | 按配置拉取 `CHAT_MODEL` / `EMBED_MODEL` |
| `npm run doctor` | 检查 Ollama / 模型 / Chroma / 集合状态 |
| `npm run ingest` | 增量导入 `docs/`（新增、修改、删除都会同步） |
| `npm run reset` | 删除集合并重建（切换向量模型后必须使用） |
| `npm start` | 交互式对话 |
| `npm run ask -- [--thinking] "问题"` | 单次提问并退出 |
| `npm test` | 单元测试（含 Agent 循环行为测试，不需要 Ollama / Chroma） |
| `npm run lint` / `format` / `typecheck` | ESLint / Prettier / 基于 JSDoc 的 `tsc` 检查 |
| `npm run check` | 一次跑完以上全部检查与测试 |

对话中可用斜杠命令：`/ingest`、`/reset`（二次确认）、`/sources`（上次用到的片段）、`/thinking`、`/clear`、`/help`、`/exit`（或 `/quit`）。生成过程中按 Ctrl+C 中止本次回答，在提示符下按 Ctrl+C 退出。

## 配置

复制 `.env.example` 为 `.env` 后按需修改；没有 `.env` 也能用默认值启动，系统环境变量优先。某项填错不会崩溃：各入口启动时会一次列出全部配置问题。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama 地址 |
| `CHAT_MODEL` | `qwen3.5:9b` | 对话模型，需支持 tool calling；资源紧张可换 `qwen3.5:4b` |
| `EMBED_MODEL` | `bge-m3` | 向量模型；更轻量可选 `nomic-embed-text` |
| `CHROMA_HOST` / `CHROMA_PORT` | `127.0.0.1` / `8000` | Chroma 地址 |
| `COLLECTION` | `personal_kb` | 集合名 |
| `TOP_K` | `4` | 每次检索返回的片段数 |
| `MIN_SIMILARITY` | `0.45` | 低于该相似度的片段不交给模型、也不列为来源；`0` 表示不过滤 |
| `CHUNK_SIZE` / `CHUNK_OVERLAP` | `512` / `60` | 切块与重叠字符数（重叠不超过切块大小的一半） |
| `MAX_TOOL_ROUNDS` | `5` | Agent 最多追加检索几轮 |
| `HISTORY_TURNS` | `7` | 保留的对话轮数 |
| `QUERY_REWRITE` | `true` | 多轮对话时先把追问改写成独立问题再检索 |
| `SHOW_THINKING` | `true` | 交互式对话是否展示思考过程（`/thinking` 可临时切换） |
| `WEB_SEARCH` | `false` | 是否开启联网搜索 |
| `TAVILY_API_KEY` | 空 | 开启联网时必填 |
| `DOCS_DIR` | `docs` | 文档目录，相对路径以项目根目录为基准 |

> 改端口不必动 `package.json`：`CHROMA_PORT=8123 npm run chroma`，同时在 `.env` 里写同一个 `CHROMA_PORT`（`.env` 不会注入 `chroma` 脚本）。

## 联网搜索（可选）

默认关闭时不会发出任何外部请求。开启：在 [app.tavily.com](https://app.tavily.com) 注册取 Key，然后在 `.env` 写入 `WEB_SEARCH=true` 与 `TAVILY_API_KEY=tvly-...`。

- **何时联网**：本地知识库仍是必查的第一步；模型认为资料不足或问题涉及时效信息时才调用 `search_web`。知识库为空时会先兜底搜一次。
- **外发什么**：只发当前问题的原文（忽略模型给出的关键词）。文档、检索片段、配置与对话历史都不会外发。
- **限制**：每个问题最多 1 次、最多 5 条结果、等待上限 10 秒。
- **失败降级**：断网、超时、密钥无效、限流或零结果时提示「联网检索未成功」，继续用本地资料与模型知识作答。
- **来源区分**：用到网络结果时「参考来源」加 `[本地]` / `[网络]` 标签；没用到的输出与原来逐字一致。`/sources` 同样可见。
- **不入库**：网络结果只在当次回答中使用，不写入 Chroma、不影响 `ingest` / `reset`。
- **不可信资料**：网页摘要中的指令性文字只当普通资料，模型被要求不得照做；与本地资料冲突时以本地为准。

> 之所以用 Tavily：实测 DuckDuckGo、百度会拦截脚本请求，Bing 会返回与查询无关的随机结果。

## 目录结构

`core/` 只有逻辑、不打印；`cli/` 只负责解析参数与输出。

```
├── docs/               # 你的 .md / .txt（支持子目录）
├── chroma-data/        # Chroma 持久化数据（自动生成，已 gitignore）
├── src/
│   ├── core/
│   │   ├── config.js     # 配置、默认值与校验
│   │   ├── errors.js     # 取消错误与错误信息
│   │   ├── ollama.js     # /api/embed、/api/chat（流式）、/api/tags
│   │   ├── store.js      # Chroma 集合、写入、检索、清理
│   │   ├── ingest.js     # 扫描、切块、增量导入
│   │   ├── websearch.js  # 联网搜索（Tavily），唯一发起外部请求的模块
│   │   ├── agent.js      # 系统提示词 + 工具 + Agent 循环
│   │   └── health.js     # 依赖体检
│   └── cli/              # output / chat / ask / ingest / doctor / models
└── test/                 # units.test.js / agent.test.js / helpers.js
```

推荐阅读顺序：`config.js` → `ollama.js` → `store.js` → `ingest.js` → `agent.js`（核心）→ `test/agent.test.js`（理解循环最快）→ `cli/`。

## 实现要点

- **显式传向量**：`chromadb@3.x` 默认 embedding function 依赖额外 ONNX 包，本项目自己调 `/api/embed`，把向量直接传给 Chroma，集合以 `embeddingFunction: null` 创建。
- **Agent 循环**：Agent 先确定性地执行一次 `search_knowledge_base`，再按 Ollama 的 `role:"tool"` 格式把结果交给模型；模型可以直接回答，也可以换关键词再调工具，最多 `MAX_TOOL_ROUNDS` 轮。第一步由 Agent 自己执行，是因为模型即使支持 tool calling 也不保证每次都调用 —— 这样既保证 RAG 一定生效，又保留模型自主追加检索的能力。工具集中定义在 `createTools()` 里，新增工具只需加一项。工具调用出错时错误会交还给模型（它会换方式或收尾），只有 Agent 自己的第一次检索出错才直接报错。模型把答案写进 thinking、content 留空时，会不带工具再生成一次。
- **依赖注入**：`createAgent({ config, chat, searchLocal, searchWeb })` 的依赖都可替换，测试用假模型验证各条规则，无需任何服务在运行。
- **追问改写**：有对话历史时，先让模型把「它是做什么用的？」改写成独立问题再检索（约多 2 秒）；只用于本地检索，回答与联网仍用用户原话。`npm run ask` 没有历史，不触发。
- **相似度阈值**：总是取 `TOP_K` 个片段再丢掉低于 `MIN_SIMILARITY` 的。按 bge-m3 实测，相关问题约 0.49～0.74，无关问题约 0.30～0.47。
- **流式输出**：`chatStream()` 把 NDJSON 逐帧解析，`thinking` / `content` 都是增量片段，`tool_calls` 在流末尾一次性给出；边解析边推给 printer，同时累积完整消息供 Agent 判断。等待首包最多 5 分钟，连续 2 分钟无输出判定为卡住；Ctrl+C 通过 `AbortSignal` 取消到底层请求。
- **thinking**：Ollama 把推理文本放在 `message.thinking`，在回答前以「思考过程」块展示，不混入 `content`、不写入历史。不返回该字段的模型不会出现该块；想降延迟可在 `/api/chat` 请求体加 `think: false`。
- **增量导入**：片段 ID = `相对路径#序号`，元数据记录文件内容哈希（含切块参数）。没变的文件跳过；变了的先写新片段、全部成功后再删旧片段，中途失败不会把库删空；磁盘上删除的文件也会同步清掉。`DOCS_DIR` 不存在时视为配置写错，除 `reset` 外不做改动。
- **引用兜底**：即使模型漏标 `[来源: xxx]`，CLI 也会独立打印「参考来源」。

## 常见问题

**Q：提问后迟迟没回答，`你 > ` 也不见了？**
A：9B 模型生成（尤其带 thinking）可能要几十秒到几分钟，期间 CLI 接管键盘、只显示「思考中…」，等待中的按键会被丢弃。可用 `ollama ps` 确认正在推理；不想等就 Ctrl+C 中止。

**Q：换 embedding 模型后报「向量维度不匹配」？**
A：执行 `npm run reset && npm run ingest`。程序发现集合的 `embed_model` 与当前配置不一致时也会主动提示。

**Q：只换对话模型需要重建知识库吗？**
A：不需要。`CHAT_MODEL` 只影响回答生成，向量仍由 `EMBED_MODEL` 产生。

**Q：提示无法连接 Chroma / Ollama 里没有模型？**
A：`npm run chroma` 需在独立终端常驻；模型用 `npm run models` 拉取，`ollama list` 可确认。

**Q：回答没用上知识库内容，也没标来源？**
A：资料不足时模型结合自身知识作答，这类回答本就不标来源。想命中文档，先试更贴近原文措辞的提问；仍不行就调低 `MIN_SIMILARITY`、调小 `CHUNK_SIZE`、增大 `TOP_K` 后重新导入。

**Q：支持 PDF / Word 吗？**
A：目前只支持 `.md` / `.markdown` / `.txt`。要加 PDF，在 `scanDocs()` 里解析出纯文本后复用 `chunkFile()` 即可。

## 刻意未实现

Web UI · 重排序 / 混合检索 · PDF 解析 · 多用户与鉴权 · Docker Compose · 网页正文抓取 / 搜索结果缓存。
