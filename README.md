# DBX 观测工作台

**dbx-observation-studio** —— 把 DBX 宿主自己的观测事件流变成一块能看懂、能查、能带走的仪表盘。

它不连数据库、不注册驱动、不碰用户数据：只订阅宿主已经发出的 `host.observe:*` 事件（查询、连接、AI、传输、插件五类），在面板里做实时流、覆盖率、耗时分布、诊断发现和审计导出。

## 它长什么样

```
分析  事件流  审计
┌ 实时吞吐 · 近 2 分钟 ──────────────────────────────── 990 条/分钟 ┐
│      ╱╲    ╱╲    ╱╲    ╱╲    ╱╲    ╱╲    ╱╲                      │
│  −2 分钟              −1 分钟                            现在     │
└──────────────────────────────────────────────────────────────────┘
┌ 事件 1,296 ┬ 宿主丢弃 3 ┬ 查询 160/41/0 ┬ 查询耗时 40/120/120ms ┐
└ 连接 40/0/0 ┴ AI 工具 82/41/0 ┴ 传输 1/1/0 ┴ 插件 40/0/40 ┴ 在途 ┘
```

- **信号带**：120 个 1 秒桶，按事件类目堆叠，带真实时间轴。密集区、空窗期一眼可见；鼠标划过读该秒各类条数。
- **主次分明的 KPI**：首屏 8 张（事件、丢弃、查询、连接、AI 工具、传输、插件、在途）。三位并列的数把失败数标红，但 `textContent` 仍是 `160 / 41 / 0`，读屏与复制不受影响。
- **诊断发现**：慢查询/慢工具阈值可调，可复制或保存 Markdown 报告。
- **覆盖晶格**：28 种已知事件按类目上色，点任意一格跳到事件流并按该事件筛好。
- **事件流**：带计数的类目芯片 + 两分钟密度条 + 类目色点；`/` 直接聚焦搜索。
- **审计**：飞行记录仪形态——REC 脉搏、容量条（16 MB 上限，>70% 转琥珀）、结构化最近 10 条、带行号可折叠的 JSONL 磁带、导出前确认条数与体积。
- **可玩但不吵**：`1` `2` `3` 切视图，`/` 搜索，`P` 暂停，`?` 说明；数值变化闪一下荧光（减少动效偏好下自动关闭）。

## 安装

1. DBX → 插件页 → 从本地文件安装，选择 `dist/*.dbxp`。
2. 本地打出的包**未签名**：首次安装需要在插件页允许本地/未签名插件；服务端形态设 `DBX_ALLOW_UNSIGNED_PLUGINS=1`。
3. 装好后在侧边栏打开「观测工作台」。面板只显示打开之后到达的事件——没数据时先跑一条 SQL。

## 开发

```bash
npm install                # 只为测试（happy-dom）
npm run check              # 校验 manifest / 图标 / 入口 / 权限一致性
npm test                   # 40 个用例，直接驱动真实的 ui/index.html
npm run package            # 产出 dist/*.dbxp + *.artifact.json
```

改 UI 只需要动 `ui/index.html`——单文件、无构建、无外部请求。测试用 happy-dom 加载这份文件里唯一的 `<script>`，通过 `window.dbxPlugin` 走宿主的同一套接口，所以测的就是发出去的那份界面。

`tests/harness.html` 是浏览器里的快速预览：起一个静态服务打开它即可（用 `tests/scenarios.mjs` 造数据）。

## 目录

```
manifest.json          插件身份、权限、工作台贡献点
dbx-plugin.toml        打包范围（只收 assets/ 与 ui/）
.dbx-store.json        商店卡片元数据
ui/index.html          面板全部代码（HTML + CSS + JS，单个 <script>）
assets/plugin.svg      图标
tests/                 happy-dom 测试 + 数据场景 + 浏览器预览
scripts/               check-manifest / sync-version / package
```

## 权限

只申请 `host.observe:queries|connections|ai|transfers|plugins`。没有 `host.storage`，所以阈值和视图偏好只在内存里，重开面板回默认值——这是刻意的，先不碰持久化。

## 版本与发布

`manifest.json` 是版本的唯一来源：

```bash
node scripts/sync-version.mjs 0.4.0   # 同步到 package.json 并提示人工确认
```

推 release 后由 `.github/workflows/plugin-release.yml` 调上游可复用的打包 workflow 产出资产。仓库里的 `source` / `homepage` 字段留空，正式发布前补上你自己的仓库地址。

## 常见问题

- `npm run package` 需要 `dbx-plugin` 在 PATH 上；没有的话在 dbx 仓库里 `cargo build -p dbx-plugin`，再把生成的二进制加进 PATH。
- `npm install` 打印 `up to date` 却没有 `node_modules`：说明 `NODE_ENV=production` 把 devDependencies 略过了，用 `npm install --include=dev`。
- 装上去面板全是 0：面板只统计打开之后到达的事件，先跑一条查询或让 AI 动一下。

## 许可

MIT
