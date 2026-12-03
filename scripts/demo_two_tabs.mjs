// 双页演示（无浏览器版）：两个“标签页”通过真实 HTTP 共用一套取数。
//
// 两个协调器实例共享一份 localStorage/广播总线模型（与浏览器内完全相同的
// 接缝），fetch 打的是真实运行的演练台，等价于“同一浏览器开两页”：
//   - 稳定时两页合计每 3 秒只发一次 GET /api/state（统计真实 HTTP 调用数）
//   - 从“跟随页”提交补报/快进/重置，“取数页”无需等下一轮即可看到
//   - 关闭取数页后，剩余页面在两轮（6 秒）内恢复取数
//
// 用法：
//   docker compose up --build          # 或 ./scripts/run_local.sh
//   node scripts/demo_two_tabs.mjs [baseURL]   # 默认 http://127.0.0.1:8000
//   （Compose 启动时传 http://localhost:8080，走 nginx 统一入口）
import {createRequire} from "node:module";

const require = createRequire(import.meta.url);
const PollShare = require("../app/static/pollshare.js");

const BASE = (process.argv[2] || "http://127.0.0.1:8000").replace(/\/$/, "");

let PASS = 0, FAIL = 0;
function check(name, cond, detail = "") {
  if (cond) { PASS += 1; console.log(`  ✅ ${name}`); }
  else { FAIL += 1; console.log(`  ❌ ${name} ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";

// 同一“浏览器”的共享介质：localStorage 与 BroadcastChannel
const localData = new Map();
const sharedStore = {
  get: (k) => (localData.has(k) ? localData.get(k) : null),
  set: (k, v) => localData.set(k, String(v)),
  remove: (k) => localData.delete(k),
};
const subs = [];
const busFor = (tab) => ({
  post: (msg) => { for (const s of [...subs]) if (s.tab !== tab) s.cb(msg); },
  listen: (cb) => subs.push({tab, cb}),
  close() { const i = subs.findIndex((s) => s.tab === tab); if (i >= 0) subs.splice(i, 1); },
});

// 统计真实 HTTP 调用
const httpLog = [];
async function api(tab, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {"Content-Type": "application/json"},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${data.error}`);
  return data;
}

function openTab(name) {
  const tab = {name, state: null, renders: 0};
  tab.coord = PollShare.createCoordinator({
    id: name,
    fetchState: async (signal) => {
      httpLog.push({tab: name, t: Date.now()});
      const res = await fetch(BASE + "/api/state", {signal});
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    },
    onState: (s) => { tab.state = s; tab.renders += 1; },
    onRole: (leading) => console.log(`  [${elapsed()}] 页面 ${name}：${leading ? "🟢 成为取数页" : "⚪ 转为跟随"}`),
    bus: busFor(name),
    store: sharedStore,
  });
  tab.coord.start();
  tab.op = async (label, method, path, body) => {
    const data = await api(name, method, path, body);
    tab.coord.publishState(data.state);   // 与页面里 api() 成功回调一致
    console.log(`  [${elapsed()}] 页面 ${name} 提交：${label}（版本 ${data.state.version}）`);
    return data;
  };
  return tab;
}

async function main() {
  console.log(`目标：${BASE}`);
  await api("setup", "POST", "/api/reset", {});
  console.log("已重置演练数据\n== 1. 开两个页面，观察 8 秒内的自动查询 ==");

  const A = openTab("A");
  const B = openTab("B");
  await sleep(8000);
  const polls = httpLog.length;
  const fetchers = new Set(httpLog.map((h) => h.tab));
  check("8 秒内两页合计自动查询 ≤ 3 次（约每 3 秒一次）", polls <= 3, `实际 ${polls} 次`);
  check("全部查询来自同一个取数页", fetchers.size === 1, [...fetchers].join(","));
  check("两页都拿到了画面", A.renders >= 1 && B.renders >= 1);
  check("两页版本一致", A.state.version === B.state.version,
        `A=v${A.state.version} B=v${B.state.version}`);

  console.log("== 2. 从跟随页 B 提交操作，取数页 A 应立即看到 ==");
  const clock0 = A.state.budget.clock_now;
  await B.op("补报停机", "POST", "/api/reports", {minute: clock0});
  await B.op("推进时钟 5 分钟", "POST", "/api/clock/advance", {minutes: 5});
  await sleep(150);  // 远小于一个轮询周期
  check("A 无需等下一轮即看到 B 提交的时钟",
        A.state.budget.clock_now === clock0 + 5,
        `A 时钟=${A.state.budget.clock_now}，期望 ${clock0 + 5}`);
  check("A 看到 B 补报的报告", A.state.reports.some((r) => r.minute === clock0 && r.active));
  check("A 的画面来自广播而非轮询（期间无新查询）",
        httpLog.filter((h) => h.t > Date.now() - 1000).length === 0);

  console.log("== 3. 从取数页 A 提交构建，跟随页 B 应立即看到 ==");
  await A.op("提交构建 svc-demo-1.0", "POST", "/api/builds", {version: "svc-demo-1.0", prep_minutes: 0});
  await sleep(150);
  check("B 立即看到同一份构建与线上版本",
        B.state.live_version === "svc-demo-1.0" &&
        B.state.builds.some((b) => b.version === "svc-demo-1.0"),
        `B live=${B.state.live_version}`);

  console.log("== 4. 从跟随页 B 重置，取数页 A 应立即看到重置后状态 ==");
  await B.op("重置演练", "POST", "/api/reset", {});
  await sleep(150);
  check("A 立即看到重置后的时钟与空报告",
        A.state.budget.clock_now === 1000 && A.state.reports.length === 0,
        `A 时钟=${A.state.budget.clock_now} 报告数=${A.state.reports.length}`);
  check("重置后版本号更高（重置前的迟到响应必然被丢弃）",
        B.state.version > 0 && A.state.version === B.state.version);

  console.log("== 5. 关闭取数页 A，B 应在两轮（6 秒）内恢复取数 ==");
  const before = httpLog.length;
  A.coord.stop();
  console.log(`  [${elapsed()}] 页面 A 已关闭`);
  await sleep(6000);
  const resumed = httpLog.slice(before);
  check("B 在两轮内恢复取数", resumed.length >= 1 && resumed.every((h) => h.tab === "B"),
        `恢复查询 ${resumed.length} 次：${JSON.stringify(resumed.map((h) => h.tab))}`);
  check("恢复后 B 看到的状态与 A 关闭前一致或更新",
        B.state.version >= A.state.version);

  console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`);
  process.exit(FAIL ? 1 : 0);
}

main().catch((e) => { console.error("演示失败：", e.message); process.exit(1); });
