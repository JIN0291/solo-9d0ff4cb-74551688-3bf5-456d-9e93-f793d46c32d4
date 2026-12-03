/*
 * 多标签页共用取数协调器（同一浏览器、同源页面）。
 *
 * 目标：
 *  - 稳定运行时，所有页面加起来每 3 秒只发一次 /api/state 自动查询，
 *    新开的页面直接接入，不新增轮询。
 *  - 取数页关闭、或一次查询挂起时，只要还有可用页面，两轮（6 秒）内恢复取数。
 *  - 任一页面提交操作成功后，其它页面立即看到同一份已提交状态，无需等下一轮。
 *  - 迟到的查询/操作响应（包括重置前发出、重置后才到达的）不覆盖更新的画面。
 *
 * 机制：
 *  1. localStorage 认领 + 心跳选主：同一时刻只有“取数页”轮询；认领带 TTL，
 *     取数页关闭/冻结后认领过期，跟随页自动接管并立即补一轮查询。
 *  2. 每次查询带 AbortController 超时：挂起的查询被中止后按 retryMs 快速重试，
 *     挂起本身不会造成超过两轮的停顿。
 *  3. BroadcastChannel（缺失时退化为 storage 事件）：操作成功后的最新状态即时
 *     广播给其它页面；最新状态同时写入 localStorage 缓存，新页面打开即有画面。
 *  4. 服务端 state.version 全库单调递增（重置也递增）：所有入口（轮询响应、
 *     操作响应、广播、缓存）统一经 accept() 过滤，版本不新的状态一律丢弃。
 *
 * 该文件不直接引用浏览器专有全局对象（fetch/localStorage/定时器均通过参数
 * 注入），因此同一文件可在 Node 中加载做行为自测（tests/test_pollshare.mjs）。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = mod;
  else root.PollShare = mod;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const DEFAULTS = {
    intervalMs: 3000,      // 稳定运行时的取数周期
    fetchTimeoutMs: 4500,  // 单次查询挂起的容忍上限，超时即中止并快速重试
    retryMs: 800,          // 查询失败/被中止后的重试间隔
    hbMs: 1000,            // 取数页心跳周期，也是跟随页检查认领的周期
    leaderTtlMs: 2600,     // 认领有效期：超过即认为取数页已消失
    claimSettleMs: 220,    // 认领后确认没有竞争者的等待窗口
    leaderKey: "drill.poll.leader",
    cacheKey: "drill.poll.cache",
  };

  function createCoordinator(opts) {
    const cfg = Object.assign({}, DEFAULTS, opts || {});
    if (typeof cfg.fetchState !== "function") throw new Error("fetchState 必填");
    const fetchState = cfg.fetchState;   // (signal) => Promise<state>
    const onState = cfg.onState || function () {};
    const onRole = cfg.onRole || function () {};
    const bus = cfg.bus || {post() {}, listen() {}, close() {}};
    const timer = cfg.timer || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
      now: () => Date.now(),
    };
    const id = cfg.id || ("tab-" + Math.random().toString(36).slice(2) + "-" + timer.now());

    // localStorage 不可用（隐私模式/超限）时退化为页内内存：该页独立轮询，
    // 行为等同于改造前，页面功能不受影响。
    const mem = new Map();
    const rawStore = cfg.store;
    const store = rawStore ? {
      get(k) { try { return rawStore.get(k); } catch (e) { return mem.has(k) ? mem.get(k) : null; } },
      set(k, v) { try { rawStore.set(k, v); } catch (e) { mem.set(k, v); } },
      remove(k) { try { rawStore.remove(k); } catch (e) { mem.delete(k); } },
    } : {
      get(k) { return mem.has(k) ? mem.get(k) : null; },
      set(k, v) { mem.set(k, v); },
      remove(k) { mem.delete(k); },
    };

    let lastVersion = -1;   // 本页已采用的最高状态版本
    let isLeader = false;
    let claiming = false;
    let stopped = false;
    let checkTimer = null;
    let hbTimer = null;
    let pollTimer = null;

    // ---- 版本闸门：所有状态入口的唯一通道 ----
    function accept(state) {
      const v = state && typeof state.version === "number" ? state.version : null;
      if (v === null || v <= lastVersion) return false;  // 迟到/过期，丢弃
      lastVersion = v;
      onState(state);
      return true;
    }

    function saveCache(state) {
      try { store.set(cfg.cacheKey, JSON.stringify({v: state.version, state})); } catch (e) {}
    }

    function loadCache() {
      try {
        const raw = store.get(cfg.cacheKey);
        if (!raw) return null;
        const o = JSON.parse(raw);
        return o && o.state && typeof o.state.version === "number" ? o.state : null;
      } catch (e) { return null; }
    }

    // ---- 认领（选主） ----
    function readClaim() {
      try { return JSON.parse(store.get(cfg.leaderKey) || "null"); } catch (e) { return null; }
    }
    function claimFresh(c) { return !!c && (timer.now() - c.ts) < cfg.leaderTtlMs; }
    function claimIsMine() { const c = readClaim(); return !!c && c.id === id; }
    function writeClaim() {
      store.set(cfg.leaderKey, JSON.stringify({id, ts: timer.now()}));
    }

    function maybeLead() {
      if (isLeader || claiming || stopped) return;
      if (claimFresh(readClaim())) return;   // 已有在任取数页
      claiming = true;
      writeClaim();
      timer.setTimeout(() => {
        claiming = false;
        if (isLeader || stopped) return;
        const c = readClaim();
        if (c && c.id === id) becomeLeader();
        // 否则竞争者认领成功，保持跟随，下个检查周期再看
      }, cfg.claimSettleMs);
    }

    function becomeLeader() {
      isLeader = true;
      writeClaim();
      hbTimer = timer.setInterval(heartbeat, cfg.hbMs);
      onRole(true);
      runPoll();  // 接管后立即补一轮，不等下一个周期
    }

    function stepDown() {
      if (!isLeader) return;
      isLeader = false;
      timer.clearInterval(hbTimer);
      timer.clearTimeout(pollTimer);
      onRole(false);
    }

    function heartbeat() {
      if (!isLeader || stopped) return;
      const c = readClaim();
      if (c && c.id !== id && claimFresh(c)) { stepDown(); return; }  // 已被他人接管
      writeClaim();
    }

    // ---- 取数（仅取数页执行） ----
    function schedulePoll(delay) {
      if (!isLeader || stopped) return;
      timer.clearTimeout(pollTimer);
      pollTimer = timer.setTimeout(runPoll, delay);
    }

    async function runPoll() {
      if (!isLeader || stopped) return;
      if (!claimIsMine()) { stepDown(); return; }  // 解冻后发现自己已被取代
      const ctrl = new AbortController();
      const timeout = timer.setTimeout(() => ctrl.abort(), cfg.fetchTimeoutMs);
      let state = null;
      let ok = false;
      try {
        state = await fetchState(ctrl.signal);
        ok = true;
      } catch (e) {
        ok = false;  // 失败/挂起被中止：静默，按 retryMs 重试
      } finally {
        timer.clearTimeout(timeout);
      }
      if (!isLeader || stopped) return;
      if (ok) {
        if (accept(state)) {
          saveCache(state);
          bus.post({type: "state", from: id, state});
        }
        schedulePoll(cfg.intervalMs);
      } else {
        schedulePoll(cfg.retryMs);
      }
    }

    // ---- 对外接口 ----
    // 任一页面操作成功后调用：本地立即采用（版本闸门过滤迟到响应），
    // 并广播 + 写缓存，其它页面无需等下一轮即可看到同一份已提交状态。
    function publishState(state) {
      if (!accept(state)) return false;
      saveCache(state);
      bus.post({type: "state", from: id, state});
      if (isLeader) schedulePoll(cfg.intervalMs);  // 已是最新，重新计满一个周期
      return true;
    }

    bus.listen((msg) => {
      if (stopped || !msg || msg.from === id) return;
      if (msg.type === "state") {
        if (accept(msg.state)) {
          saveCache(msg.state);
          if (isLeader) schedulePoll(cfg.intervalMs);
        }
      }
    });

    function start() {
      const cached = loadCache();
      if (cached) accept(cached);          // 新开的页面先渲染缓存，立即有画面
      onRole(false);                       // 初始一律按跟随页展示，接管后再翻牌
      checkTimer = timer.setInterval(maybeLead, cfg.hbMs);
      maybeLead();
    }

    function stop() {
      stopped = true;
      timer.clearInterval(checkTimer);
      stepDown();
      const c = readClaim();
      if (c && c.id === id) store.remove(cfg.leaderKey);  // 主动释放，跟随页可立即接管
      if (bus.close) bus.close();
    }

    return {
      start, stop, publishState,
      isLeader: () => isLeader,
      lastVersion: () => lastVersion,
    };
  }

  // 浏览器消息总线：优先 BroadcastChannel，缺失时退化为 storage 事件
  //（storage 事件只在其它页面触发，天然是“发给别人”的广播）。
  function createBus(name) {
    if (typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel(name);
      return {
        post(msg) { try { bc.postMessage(msg); } catch (e) {} },
        listen(cb) { bc.onmessage = (ev) => cb(ev.data); },
        close() { try { bc.close(); } catch (e) {} },
      };
    }
    const key = name + ".bus";
    let cb = null;
    const handler = (ev) => {
      if (ev.key !== key || !ev.newValue || !cb) return;
      try { cb(JSON.parse(ev.newValue)); } catch (e) {}
    };
    if (typeof window !== "undefined") window.addEventListener("storage", handler);
    return {
      post(msg) {
        try {
          localStorage.setItem(key, JSON.stringify(Object.assign({_nonce: Math.random()}, msg)));
        } catch (e) {}
      },
      listen(fn) { cb = fn; },
      close() { if (typeof window !== "undefined") window.removeEventListener("storage", handler); },
    };
  }

  function browserStore() {
    return {
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
      remove: (k) => localStorage.removeItem(k),
    };
  }

  return {createCoordinator, createBus, browserStore, DEFAULTS};
});
