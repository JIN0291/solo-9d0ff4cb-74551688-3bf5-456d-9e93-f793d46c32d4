# 停机预算演练台（Flask + Docker Compose）

给发布值班员的演练页：在一个可控的“演练时钟”下，管理**最近 30 分钟滚动窗口**
的停机预算，提交带准备延时的本地样例构建，观察预算耗尽时构建如何待发、
预算恢复后如何自动续办，并通过独立的**服务入口**确认线上实际生效的版本。

## 领域规则

1. **滚动窗口**：预算统计区间为 `[clock_now - 29, clock_now]`，共 30 个分钟槽；
   时钟由值班员在页面手动推进，旧报告随时钟自然滑出窗口、释放预算。
2. **同分钟去重**：同一分钟可补报多份停机报告，但该分钟只扣 1 次预算；
   撤回其中一份后若仍有有效报告，该分钟继续占用，撤回最后一份才释放。
3. **预算用完可提交、不可切换**：构建照常进入 `waiting` 队列，线上版本保持不变。
4. **自动续办（FIFO）**：任何状态变化（推进时钟、撤回、改预算、提交构建）都会
   触发评估——按提交顺序检查待发构建，已到就绪时刻且**当时**预算有余才切换；
   每个候选切换前都重新核对预算，中途预算再次耗尽则停止，后面的候选不允许插队。
5. **切换不扣预算**：只有停机分钟占预算；因此预算有余时队列中所有已就绪候选
   会依次续办。
6. **服务入口与控制台分离**：网关只读数据库，对外暴露当前线上版本；
   没有已上线构建时返回 503，待发构建不会提前暴露。

## 用 Docker Compose 启动

```bash
docker compose up --build
# 控制台：    http://localhost:8080/
# 服务入口：  http://localhost:8080/gateway/version   （页面右上角链接）
# 直连网关：  http://localhost:8080/gateway/
```

| 服务 | 容器端口 | 职责 |
| --- | --- | --- |
| `web` | 8000 | 演练控制台页面 + 操作 API |
| `gateway` | 8001 | 服务入口，只读返回当前线上版本 |
| `proxy` (nginx) | 8080→80 | 统一入口：`/` 控制台，`/gateway/` 服务入口 |

数据保存在命名卷 `drill-data`（`/data/drill.db`，SQLite），两个容器共享。

## 页面能做什么

- 设置停机预算（分钟）
- 补报 / 撤回停机报告（按分钟去重，撤回按报告 id 独立操作）
- 推进演练时钟（推进后重算窗口并自动续办）
- 提交带准备延时的本地样例构建（版本号唯一，就绪时刻 = 提交时钟 + 延时）
- 查看构建队列（线上 / 待发·准备中 / 待发·已就绪）、报告明细和事件日志
- 右上角打开服务入口，核对实际生效版本
- 一键重置演练数据

## 多标签页共用取数

同一浏览器开多个演练页时，全部页面共享一套取数（`app/static/pollshare.js`）：

- **只有一个“取数页”轮询**：页面通过 localStorage 认领 + 心跳选主，
  稳定运行时所有页面加起来每 3 秒只发一次 `GET /api/state`；
  新开的页先渲染 localStorage 缓存，随后实时接收广播，不新增轮询。
  页面右上角标识当前页是“本页取数”还是“共用取数”。
- **两轮内恢复**：取数页每 1 秒续一次认领（有效期 2.6 秒）。取数页关闭
  （`pagehide` 时主动释放认领）或冻结时，跟随页在下一轮检查中接管并立即
  补一轮查询；单次查询挂起超过 4.5 秒会被 AbortController 中止并快速重试。
  两条路径的恢复时间都在两轮（6 秒）以内。
- **操作即时同步**：补报、撤回、推进时钟、提交构建、重置都可从任一页提交；
  响应里携带的已提交状态（`state`）经 BroadcastChannel 广播，其它页面
  无需等下一轮即可看到同一份时钟、预算、报告和构建状态。
- **迟到响应不覆盖画面**：服务端为每次提交性修改（含重置）把
  `state.version` 单调 +1；页面的所有状态入口（轮询响应、操作响应、
  广播、缓存）统一过版本闸门，版本不新的一律丢弃——包括重置前发出、
  重置后才到达的响应。
- 无 BroadcastChannel 时退化为 storage 事件广播；localStorage 不可用时
  退化为每页独立轮询（等同改造前行为），页面功能不受影响。

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 全量快照（`version` 状态版本号、预算、报告、构建、日志） |
| POST | `/api/clock/advance` | `{"minutes": 5}` 推进时钟 |
| POST | `/api/budget` | `{"budget": 4}` 设置预算 |
| POST | `/api/reports` | `{"minute": 1000}` 补报停机 |
| DELETE | `/api/reports/<id>` | 撤回指定报告 |
| POST | `/api/builds` | `{"version":"x-1.0","prep_minutes":3}` 提交构建 |
| POST | `/api/reset` | 清空演练数据（版本号照常用 +1，不回头） |
| GET | `/service/version` | 控制台侧的线上版本查询 |
| GET | `gateway /version` | 服务入口（无线上版本返回 503） |

所有写接口的响应都带 `state`（含 `version`）——即本次提交后的全量快照，
页面用它本地渲染并广播给其它标签页。

## 无 Docker 时的本地运行

仓库可在仅具备 Python 3.11 的环境运行（Flask 装到项目内 `.pylib`，
不污染系统环境）：

```bash
# 一次性准备依赖（需要网络）
python3 get-pip.py --break-system-packages --target=.pylib   # 如系统无 pip
PYTHONPATH=.pylib python3 -m pip install --target=.pylib -r requirements.txt

# 启动两个进程（:8000 控制台、:8001 网关）
./scripts/run_local.sh

# 另开终端，跑真实 HTTP 实测（21 项断言）
PYTHONPATH=.pylib python3 scripts/http_smoke.py

# 单元/接口测试（20 个用例）
PYTHONPATH=.pylib:. python3 -m unittest -v tests.test_drill

# 多页共用取数行为自测（Node，33 项断言，无需浏览器）
node tests/test_pollshare.mjs

# 双页演示（无浏览器版，打真实 HTTP 服务，12 项断言）
node scripts/demo_two_tabs.mjs            # 默认 http://127.0.0.1:8000
```

## 两页演示（浏览器）

```bash
docker compose up --build
# 同一浏览器开两个标签页：http://localhost:8080/
```

- 一页右上角显示“🟢 本页取数”，另一页显示“⚪ 共用取数”；
  开发者工具 Network 里只有取数页每 3 秒发一次 `/api/state`。
- 关掉取数页：另一页 1~2 秒内转为取数页并恢复 3 秒轮询。
- 在任一页补报 / 撤回 / 推进时钟 / 提交构建 / 重置：另一页立即刷新，
  无需等下一轮轮询。

## 目录结构

```
app/
  engine.py      核心领域引擎（纯标准库 + sqlite3，可独立单测；含状态版本号）
  web.py         Flask 控制台（页面 + API）
  gateway.py     服务入口（只读）
  main.py        进程入口（MODE=web|gateway）
  static/pollshare.js   多标签页共用取数协调器（选主/广播/版本闸门）
  templates/index.html  单页前端（原生 JS，经协调器共用 3 秒轮询）
tests/test_drill.py     20 个 unittest 用例
tests/test_pollshare.mjs  共用取数行为自测（Node，33 项断言）
scripts/run_local.sh    本地双进程启动
scripts/http_smoke.py   真实 HTTP 三场景实测（21 项断言）
scripts/demo_two_tabs.mjs  双页演示（无浏览器版，打真实 HTTP 服务）
Dockerfile / docker-compose.yml / nginx.conf
```
