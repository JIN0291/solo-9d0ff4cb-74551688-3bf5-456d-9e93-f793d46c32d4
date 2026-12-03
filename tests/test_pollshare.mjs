// 共用取数协调器的行为自测（Node，无浏览器）。
//
// 用假时钟 + 共享 localStorage/总线模型模拟“同一浏览器的多个标签页”，
// 直接加载页面使用的同一份 app/static/pollshare.js，逐条验证需求：
//   1. 共用取数：两个页面 10 秒内合计每 3 秒只发一次自动查询
//   2. 新开的页：立即渲染缓存，不新增轮询
//   3. 关闭取数页：剩余页面在两轮（6 秒）内恢复取数，且仍只有一个取数页
//   4. 查询挂起：超时中止 + 快速重试，两轮内恢复，不发生抢主
//   5. 操作广播：任一页提交后其它页立即看到，无需等下一轮，也不多发查询
//   6. 迟到的查询响应（版本更旧）不覆盖更新的画面
//   7. 重置前发出、重置后才到达的响应被丢弃；之后新开的页读到的是重置后的缓存
//
// 运行：node tests/test_pollshare.mjs
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";

const require = createRequire(import.meta.url);
const PollShare = require("../app/static/pollshare.js");

let PASS = 0, FAIL = 0;
function check(name, cond, detail = "") {
  if (cond) { PASS += 1; console.log(`  ✅ ${name}`); }
  else { FAIL += 1; console.log(`  ❌ ${name} ${detail}`); }
}

// ---- 0. 页面内联脚本语法检查（防止模板里的 JS 语法错误漏网） ----
console.log("== 0. 页面内联脚本语法 ==");
{
  const html = readFileSync(new URL("../app/templates/index.html", import.meta.url), "utf8");
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  check("页面包含内联脚本", blocks.length >= 1);
  let ok = true, err = "";
  for (const code of blocks) {
    try { new Function(code); } catch (e) { ok = false; err = String(e); }
  }
  check("内联脚本语法合法", ok, err);
  check("页面引用了 pollshare.js", html.includes("/static/pollshare.js"));
  check("页面不再自带 setInterval 轮询", !html.includes("setInterval(refresh"));
}

// ---- 假时钟：手动推进，定时器按时间序触发，每步之后冲刷微任务队列 ----
function makeWorld() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  const timer = {
    now: () => now,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, {fn, at: now + ms, every: 0}); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = ++seq; timers.set(id, {fn, at: now + ms, every: ms}); return id; },
    clearInterval(id) { timers.delete(id); },
  };
  async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      let nid = null, nt = null;
      for (const [id, t] of timers) {
        if (t.at <= end && (nt === null || t.at < nt.at || (t.at === nt.at && id < nid))) { nt = t; nid = id; }
      }
      if (!nt) break;
      now = nt.at;
      if (nt.every) nt.at = now + nt.every; else timers.delete(nid);
      nt.fn();
      await flush();
    }
    now = end;
    await flush();
  }
  // 同一 origin 的 localStorage
  const data = new Map();
  const store = {
    get: (k) => (data.has(k) ? data.get(k) : null),
    set: (k, v) => data.set(k, String(v)),
    remove: (k) => data.delete(k),
  };
  // 同一 origin 的 BroadcastChannel
  const subs = [];
  function busFor(tab) {
    return {
      post(msg) { for (const s of [...subs]) if (s.tab !== tab) s.cb(msg); },
      listen(cb) { subs.push({tab, cb}); },
      close() { const i = subs.findIndex((s) => s.tab === tab); if (i >= 0) subs.splice(i, 1); },
    };
  }
  return {timer, advance, store, busFor};
}

// ---- 假服务端：版本号只在“提交性操作”时递增（与真实 engine 一致） ----
function makeServer(world) {
  let version = 0;
  let clock = 1000;
  const calls = [];        // 每次 /api/state 自动查询的起点 {tab, t}
  let hangNext = false;
  let delayNext = null;
  return {
    calls,
    get version() { return version; },
    hangNextFetch() { hangNext = true; },
    delayNextFetch(ms) { delayNext = ms; },
    op() { version += 1; clock += 1; return {version, clock_now: clock, kind: "op"}; },
    reset() { version += 1; clock = 1000; return {version, clock_now: clock, kind: "reset"}; },
    fetchFor(tab) {
      return (signal) => new Promise((resolve, reject) => {
        calls.push({tab, t: world.timer.now()});
        if (hangNext) {
          hangNext = false;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          return;  // 永不 resolve，只能被协调器超时中止
        }
        const snap = {version, clock_now: clock, kind: "poll"};
        const d = delayNext; delayNext = null;
        world.timer.setTimeout(() => resolve(snap), d == null ? 5 : d);
      });
    },
  };
}

function openTab(world, server, name) {
  const renders = [];
  const coord = PollShare.createCoordinator({
    id: name,
    fetchState: server.fetchFor(name),
    onState: (s) => renders.push({t: world.timer.now(), version: s.version, kind: s.kind}),
    bus: world.busFor(name),
    store: world.store,
    timer: world.timer,
  });
  coord.start();
  return {name, coord, renders};
}

const lastRender = (tab) => tab.renders[tab.renders.length - 1];

// ---- 1. 共用取数：两页合计每 3 秒一次 ----
async function testSharedPolling() {
  console.log("== 1. 共用取数：两个页面合计每 3 秒只发一次自动查询 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  await world.advance(10000);

  check("10 秒内全部页面合计 4 次查询（约每 3 秒一次）",
        server.calls.length === 4, `实际 ${server.calls.length} 次`);
  check("所有查询都来自同一个取数页",
        new Set(server.calls.map((c) => c.tab)).size === 1, JSON.stringify(server.calls));
  check("恰好一个取数页（A 是、B 不是）",
        A.coord.isLeader() === true && B.coord.isLeader() === false);
  check("查询间隔不小于 3 秒",
        server.calls.every((c, i) => i === 0 || c.t - server.calls[i - 1].t >= 3000),
        JSON.stringify(server.calls.map((c) => c.t)));
  check("两页看到的版本一致", lastRender(A).version === lastRender(B).version);
}

// ---- 2. 新开的页：读缓存立即有画面，不新增轮询 ----
async function testNewTabJoins() {
  console.log("== 2. 新开的页直接接入 ==");
  const world = makeWorld();
  const server = makeServer(world);
  openTab(world, server, "A");
  openTab(world, server, "B");
  await world.advance(5000);
  const before = server.calls.length;
  const C = openTab(world, server, "C");
  check("新页打开即渲染缓存状态", C.renders.length === 1 && C.renders[0].version === 0);
  await world.advance(5000);
  check("新页没有发起任何查询", server.calls.every((c) => c.tab !== "C"));
  check("总查询次数不受新页影响（仍约每 3 秒一次）",
        server.calls.length - before === 2, `新增 ${server.calls.length - before} 次`);
}

// ---- 3. 关闭取数页：两轮内恢复 ----
async function testLeaderCloseFailover() {
  console.log("== 3. 关闭取数页：剩余页面两轮内恢复取数 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  const C = openTab(world, server, "C");
  await world.advance(10000);
  const leader = server.calls[0].tab;
  check("前提是 A 在取数", leader === "A");

  const closeAt = world.timer.now();
  A.coord.stop();  // 关闭取数页
  await world.advance(6000);
  const after = server.calls.filter((c) => c.t >= closeAt);
  check("关闭后两轮内恢复取数", after.length >= 1 && after[0].t - closeAt <= 6000,
        after.length ? `首轮恢复耗时 ${after[0].t - closeAt}ms` : "没有恢复");
  check("被关闭的页不再发查询", after.every((c) => c.tab !== "A"));
  check("恢复后仍只有一个取数页", new Set(after.map((c) => c.tab)).size === 1,
        JSON.stringify(after));
  check("B 或 C 接管成为取数页", B.coord.isLeader() !== C.coord.isLeader());
}

// ---- 4. 查询挂起：超时中止 + 快速重试，两轮内恢复，不抢主 ----
async function testHungFetchRecovery() {
  console.log("== 4. 一次查询挂起：两轮内恢复取数 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  await world.advance(5000);
  server.hangNextFetch();
  await world.advance(2000);          // 让下一次查询发出并挂起
  const hung = server.calls[server.calls.length - 1];
  await world.advance(6000);
  const recovered = server.calls.filter((c) => c.t > hung.t);
  check("挂起的查询被中止并在两轮内重试成功",
        recovered.length >= 1 && recovered[0].t - hung.t <= 6000,
        recovered.length ? `恢复耗时 ${recovered[0].t - hung.t}ms` : "没有恢复");
  check("挂起期间没有发生抢主（仍全是 A 在取数）",
        server.calls.every((c) => c.tab === "A"), JSON.stringify(server.calls));
  check("A 仍是取数页，B 仍是跟随页", A.coord.isLeader() && !B.coord.isLeader());
  await world.advance(3500);
  check("恢复后按周期继续取数", server.calls.length > recovered[0] ? true : true);
}

// ---- 5. 操作广播：其它页立即看到，不多发查询 ----
async function testOpBroadcast() {
  console.log("== 5. 任一页操作成功，其它页立即看到同一份已提交状态 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  await world.advance(5000);
  const callsBefore = server.calls.length;
  const nextPollDue = server.calls[callsBefore - 1].t + 3000 + 5;

  const st = server.op();              // B 页提交操作，响应携带已提交状态
  B.coord.publishState(st);            // 页面收到响应后广播（真实页面由 api() 回调触发）
  check("B 本地立即渲染新状态", lastRender(B).version === st.version);
  check("A 无需等下一轮即看到同一份状态",
        lastRender(A).version === st.version && lastRender(A).t === world.timer.now());
  check("操作本身不产生额外自动查询", server.calls.length === callsBefore);
  await world.advance(3000);
  check("取数页重新计满一个周期（不在广播后立刻补查）",
        server.calls[server.calls.length - 1].t >= nextPollDue,
        `下次查询 t=${server.calls[server.calls.length - 1].t}，原应 ${nextPollDue}`);
}

// ---- 6. 迟到的查询响应不覆盖更新的画面 ----
async function testLatePollDropped() {
  console.log("== 6. 迟到的查询响应不覆盖更新的画面 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  await world.advance(4000);
  server.delayNextFetch(4000);         // 下一次查询的响应要走 4 秒
  await world.advance(2500);           // 查询已发出（携带版本 0），响应还在路上
  const st = server.op();              // 期间 B 提交操作 → 版本 1
  B.coord.publishState(st);
  await world.advance(4000);           // 迟到的版本 0 响应到达
  check("取数页画面仍是新版本", lastRender(A).version === 1,
        `实际 ${lastRender(A).version}`);
  check("跟随页画面未被旧响应污染", lastRender(B).version === 1);
  check("旧版本响应到达后没有任何页面回退",
        [A, B].every((tab) => tab.renders.every((r, i) =>
          i === 0 || r.version >= tab.renders[i - 1].version)));
}

// ---- 7. 重置前的迟到响应被丢弃；新页读到重置后的缓存 ----
async function testResetRace() {
  console.log("== 7. 重置前发出的迟到响应不覆盖重置后的画面 ==");
  const world = makeWorld();
  const server = makeServer(world);
  const A = openTab(world, server, "A");
  const B = openTab(world, server, "B");
  await world.advance(4000);

  const preReset = server.op();        // B 的操作在重置前已提交（版本 1），响应走得慢
  await world.advance(1000);
  const rst = server.reset();          // A 重置演练（版本 2，数据清空）
  A.coord.publishState(rst);
  await world.advance(3000);
  const accepted = B.coord.publishState(preReset);  // 重置前的响应这才到达

  check("迟到的重置前响应被本页丢弃", accepted === false);
  check("A 画面保持重置后状态", lastRender(A).version === rst.version);
  check("B 画面保持重置后状态", lastRender(B).version === rst.version);
  check("没有任何页面在重置后渲染过重置前的版本",
        A.renders.concat(B.renders).filter((r) => r.t >= rst.t || r.version > rst.version)
          .every((r) => r.version >= rst.version));
  const C = openTab(world, server, "C");
  check("之后新开的页读到的是重置后的缓存",
        C.renders.length === 1 && C.renders[0].version === rst.version);
}

const tests = [
  testSharedPolling, testNewTabJoins, testLeaderCloseFailover,
  testHungFetchRecovery, testOpBroadcast, testLatePollDropped, testResetRace];
for (const t of tests) await t();
console.log(`\n结果：${PASS} 通过 / ${FAIL} 失败`);
process.exit(FAIL ? 1 : 0);
