/**
 * 接口层（唯一数据出口）
 * ------------------------------------------------------------------
 * 页面只调用本文件，不直接碰 store / wx.request / wx.cloud。
 *
 * 三种数据模式（config 里自动判定，页面无需关心）：
 *   1. config.api.baseUrl 有值  → 自建 HTTP 后端（wx.request）
 *   2. config.cloud.envId 有值  → 微信云开发（wx.cloud.callFunction）
 *   3. 两者都空                 → 本地模拟（utils/store.js，设备间不联动）
 *
 * 三种模式返回的数据结构完全一致，页面代码一行都不用改。
 *
 * ── 自建后端约定 ──────────────────────────────────────────────
 *   POST {baseUrl}/api/queue/submit    body: {song,artist,nickname,message}
 *   GET  {baseUrl}/api/queue/list
 *   POST {baseUrl}/api/queue/advance
 *   POST {baseUrl}/api/queue/finish
 *   POST {baseUrl}/api/queue/cancel    body: {id}
 *   POST {baseUrl}/api/queue/reorder   body: {id, action, to}
 *   统一返回：{ ok: true, ...data }
 */
const config = require('../config/index');
const store = require('./store');
const bus = require('./bus');

const P = config.api.paths;
const USE_REMOTE = !!(config.api.baseUrl && /^https?:\/\//.test(config.api.baseUrl));
const CLOUD_ENV = String(config.cloud.envId || '').trim();
const FN_NAME = config.cloud.functionName || 'queue';

/**
 * 云端此刻是否可用
 * ------------------------------------------------------------------
 * ★ 必须是**运行时**判断，不能在模块加载时算一次。
 *
 * 原因：app.js 的 onLaunch 里才调 wx.cloud.init，
 * 而 api.js 在 App() 执行前就被 require 了。
 * 如果在加载时判断，那时 wx.cloud 还没 init → 判为不可用 →
 * 整个小程序永远走本地模式，多设备永远不同步，而且毫无征兆。
 *
 * 这个坑很隐蔽：代码看起来完全正确，只有真机多设备才暴露。
 */
function cloudAvailable() {
  if (USE_REMOTE) return false;          // 走自建后端
  if (!CLOUD_ENV) return false;           // 没配环境 ID
  if (typeof wx === 'undefined') return false;
  if (!wx.cloud) return false;            // 基础库不支持
  if (typeof wx.cloud.callFunction !== 'function') return false;
  return true;
}

/** 当前数据来源（运行时判断） */
function currentDriver() {
  if (USE_REMOTE) return 'http';
  return cloudAvailable() ? 'cloud' : 'local';
}

/** 极简请求封装 */
function request(path, options = {}) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: config.api.baseUrl + path,
      method: options.method || 'GET',
      data: options.data || {},
      timeout: 8000,
      header: Object.assign({ 'content-type': 'application/json' }, options.header || {}),
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data && res.data.ok !== undefined ? res.data : { ok: true, data: res.data });
        } else {
          reject(new Error('HTTP ' + res.statusCode));
        }
      },
      fail: reject
    });
  });
}

/* ------------------------------------------------------------------ */
/* 云调用                                                             */
/* ------------------------------------------------------------------ */

/**
 * 调云函数，统一返回 { ok, ...data }
 *
 * ★ 管理类 action 会自动带上 adminKey（服务端鉴权用）。
 *   云端把动作分成两类：
 *     公开  submit / list / meta / whoami / diag  —— 观众本来就要用
 *     管理  advance / finish / cancel / reorder … —— 必须带主控密钥
 *
 * ⚠️ 这里用的是「公开动作白名单」而不是「管理动作黑名单」——
 *   白名单的写法保证**新增任何管理动作都会自动带上密钥**，
 *   不会像黑名单那样漏一个就报「需要主控权限」。
 *   （新增动作记得判断是否要公开，否则会被自动带上 adminKey。）
 */
const PUBLIC_ACTIONS = [
  'submit', 'list', 'meta', 'whoami', 'diag', 'retract',
  'auth', 'emergencyClaim', 'clearOwner', 'setOwnerCode', 'resetOwnerCode'
];

/** 是否需要带主控密钥（不在公开白名单里的一律要带） */
function needsAdminKey(action) {
  return PUBLIC_ACTIONS.indexOf(action) === -1;
}

/**
 * 取当前的主控密钥（云端用环境变量 ADMIN_KEY 校验）
 */
function adminKey() {
  return String((config.cloud && config.cloud.adminKey) || '').trim();
}

function callFunction(action, payload) {
  return new Promise((resolve, reject) => {
    const body = Object.assign({}, payload || {});
    if (needsAdminKey(action)) {
      const key = adminKey();
      if (key) body.adminKey = key;
    }

    wx.cloud.callFunction({
      name: FN_NAME,
      data: { action, payload: body },
      success(res) {
        const r = res.result;
        if (!r) return reject(new Error('云函数无返回'));
        if (r.ok === false) {
          // 鉴权失败：这是配置问题，要明确告诉用户，不能静默降级到本地
          if (r.auth) {
            const err = new Error(r.message || '需要主控权限');
            err.auth = true;
            return reject(err);
          }
          // 事务冲突：并发写导致的暂时性冲突，可以重试。
          // ⚠️ 不能降级到本地 —— 那样观众会以为提交成功了，
          //    实际歌根本没进云端队列。
          if (r.conflict) {
            const err = new Error(r.message || '操作太频繁，请稍后重试');
            err.conflict = true;
            return reject(err);
          }
          // 不是主控：明确告诉用户，不降级
          if (r.notOwner) {
            const err = new Error(r.message || '只有本场主控可以操作队列');
            err.notOwner = true;
            // ★ 同时标 business —— 否则会被当成「基础设施故障」
            //    降级到本地执行，本地又认为自己是主控 → 静默双主控。
            err.business = true;
            // ★ 透传场景标记，让页面能区分：
            //   claimConflict —— 抢主控位失败（真的已经有人是主控了）
            //   ownerOnly     —— 普通管理动作（只有主控能做）
            if (r.claimConflict) err.claimConflict = true;
            if (r.ownerOnly) err.ownerOnly = true;
            return reject(err);
          }
          // 业务层面的拒绝（如「排麦已结束」）不是故障，
          // 打标记后原样抛出，不要触发本地降级。
          const err = new Error(r.message || '云端返回失败');
          err.business = true;
          // ★ closed 透传：观众端靠它显示「本场排麦已结束」，
          //   而不是含糊的「提交失败，请重试」让人以为是网络问题。
          if (r.closed) err.closed = true;
          // ★ stale 透传：状态已被其他设备改动
          if (r.stale) err.stale = true;
          // ★ dedupe 透传：重复提交同一首歌被云端拦截
          if (r.dedupe) err.dedupe = true;
          // ★ onePerPerson 透传：「每人限点一首」被云端拦截
          //   前端靠它显示「你已点过《xxx》」并把表单置灰。
          if (r.onePerPerson) err.onePerPerson = true;
          if (r.mySong) err.mySong = r.mySong;
          err.result = r;
          return reject(err);
        }
        resolve(r);
      },
      fail: reject
    });
  });
}

/**
 * 降级事件通知
 * ------------------------------------------------------------------
 * 静默降级是排查噩梦：页面看起来一切正常，实际数据只在本机，
 * 多设备永远不同步，用户却不知道原因。
 * 这里把降级广播出去，让页面能显示「未连接云端」并给出原因。
 */
const degradedListeners = [];

/**
 * 「云端已恢复」监听器
 * ------------------------------------------------------------------
 * 与降级监听器配对：降级后云端恢复时广播一次，
 * 页面可提示「已重新连接，多设备同步已恢复」。
 * ⚠️ 必须是**模块级**的 —— onRecovered() 在 api 对象上，
 *    拿不到 startPolling 内部的局部变量。
 */
const recoveredListeners = [];

/** 订阅降级事件，返回取消订阅函数 */
function onDegraded(fn) {
  degradedListeners.push(fn);
  return () => {
    const i = degradedListeners.indexOf(fn);
    if (i !== -1) degradedListeners.splice(i, 1);
  };
}

/** 广播降级事件 */
function emitDegraded(action, err) {
  const info = { action, message: (err && err.message) || '未知错误' };
  degradedListeners.slice().forEach((fn) => {
    try { fn(info); } catch (e) { /* 监听器出错不能影响主流程 */ }
  });
}

/**
 * 云端调用 + 失败降级
 * 云开发偶尔会因网络或环境休眠失败，演示场景下宁可退回本地
 * 也不要让页面卡在空白，所以做了兜底（可在 config.cloud 关闭）。
 *
 * ⚠️ 只有**基础设施故障**才降级；
 *    「排麦已结束」这类业务拒绝必须原样抛出，
 *    否则会退回本地继续提交成功，观众根本不知道自己被拦了。
 *
 * ★ 事务冲突（conflict）会自动重试，不降级也不打扰用户 ——
 *   多台设备同时点歌/叫号时偶发，重试一下通常就好了。
 */
function cloudCall(action, payload, localFallback, attempt, noFallback) {
  const tries = attempt || 0;
  const maxTries = 3;

  return callFunction(action, payload).catch((err) => {
    // 业务拒绝：原样抛出
    if (err && err.business) throw err;

    // 事务冲突：退避重试（60ms / 180ms）
    if (err && err.conflict && tries < maxTries) {
      const wait = 60 * Math.pow(3, tries);
      return new Promise((resolve) => setTimeout(resolve, wait))
        .then(() => cloudCall(action, payload, localFallback, tries + 1, noFallback));
    }
    // 重试到底还是冲突：原样抛出，不降级（降级会让人以为成功了）
    if (err && err.conflict) throw err;

    // 鉴权失败：配置问题，必须让用户知道
    if (err && err.auth) throw err;

    // ★ 明确禁止降级的动作（口令校验等身份相关）——
    //   本地兜底会让本机自封主控，而云端不认 → 状态分裂。
    if (noFallback) throw err;

    if (!config.cloud.fallbackToLocal) throw err;
    console.warn('[api] 云调用失败，已退回本地数据：', action, err.message);
    // 广播降级：让页面能提示「数据存本机，多设备不同步」
    emitDegraded(action, err);
    return localFallback();
  });
}

/* ------------------------------------------------------------------ */

const api = {
  /** 是否连着后端（云端或自建） */
  get isRemote() { return USE_REMOTE || cloudAvailable(); },
  /** 当前数据来源，便于页面提示用户 */
  get driver() { return currentDriver(); },

  /** 提交点歌 */
  submit(data) {
    if (USE_REMOTE) return request(P.submit, { method: 'POST', data });
    if (cloudAvailable()) return cloudCall('submit', data, () => store.submit(data));
    return Promise.resolve(store.submit(data));
  },

  /** 获取队列全量数据 */
  /**
   * 拉取队列
   * ------------------------------------------------------------------
   * ★ 云端失败时**仍然降级到本地**（页面不会空白），
   *   但要把失败**抛出来**给轮询的熔断逻辑用。
   *
   *   之前的问题是：降级时只 console.warn，
   *   每 1.5 秒刷一次「云调用失败」，控制台被刷满，
   *   真正的错误（云端根本没部署）反而被淹没。
   *   现在：降级照样发生（体验不退化），
   *   但错误会冒泡到 startPolling 的熔断判断里。
   */
  list() {
    if (USE_REMOTE) return request(P.list);
    if (cloudAvailable()) {
      return cloudCall('list', {}, () => {
        // 本地兜底：仍然返回本地数据（页面不空白），
        // 但带上 degraded 标记，让轮询知道「云端没通」。
        const data = store.list();
        data.__degraded = true;
        return data;
      });
    }
    return Promise.resolve(store.list());
  },

  /**
   * 调用本地 store，转成 Promise
   * ------------------------------------------------------------------
   * ⚠️ 不能直接写 `Promise.resolve(store.advance())` ——
   *   store 是**同步**的，权限校验失败时会**同步抛错**，
   *   而 Promise.resolve(x) 的参数是**先求值**的
   *   → 异常会在 Promise 构造阶段就抛出去，
   *     不会变成 rejection → 调用方的 .catch() 抓不到
   *   → 变成未捕获异常，页面静默无反应。
   *
   *   用这个包装把同步异常转成 rejection，语义与云端一致。
   */
  callLocal(fn) {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  },

  /** 下一首 */
  /**
   * 推进到下一首
   * @param {String} expectedCurrentId 「我以为正在唱的是哪首」
   *   传了它，云端就会校验状态没被别人改过 ——
   *   两台设备同时按「下一首」时，后者会被拒绝，不会连跳两首。
   */
  advance(expectedCurrentId) {
    if (USE_REMOTE) return request(P.advance, { method: 'POST' });
    if (cloudAvailable()) {
      // ⚠️ 必须区分「没传」和「传了空串」：
      //   · 没传（undefined）→ 云端按旧行为放行（向后兼容）
      //   · 传空串（''）    → 云端理解为「我认为现在没人唱」，
      //     如果云端已经有人在唱了 → 拒绝（stale）
      //   用 String(x || '') 会把 undefined 也变成 ''，
      //   两种语义就混在一起了 → 保护在最需要的时刻失效。
      const body = (expectedCurrentId === undefined || expectedCurrentId === null)
        ? {}
        : { expectedCurrentId: String(expectedCurrentId) };
      return cloudCall('advance', body, () => store.advance());
    }
    return api.callLocal(() => store.advance());
  },

  /** 完成当前演唱 */
  /**
   * 完成当前演唱
   * @param {String} expectedCurrentId 「我以为唱的是哪首」（并发保护）
   */
  finish(expectedCurrentId) {
    if (USE_REMOTE) return request(P.finish, { method: 'POST' });
    if (cloudAvailable()) {
      return cloudCall('finish',
        { expectedCurrentId: String(expectedCurrentId || '') },
        () => store.finish());
    }
    return api.callLocal(() => store.finish());
  },

  /** 取消 / 删除 */
  cancel(id) {
    if (USE_REMOTE) return request(P.cancel, { method: 'POST', data: { id } });
    if (cloudAvailable()) return cloudCall('cancel', { id }, () => store.cancel(id));
    return api.callLocal(() => store.cancel(id));
  },

  /**
   * 观众自助撤回自己的点歌（无需主控密钥）
   * ------------------------------------------------------------------
   * ★ 公开动作：归属校验在云端（OPENID 服务端注入，只能撤自己的）。
   *   只对「自己提交且仍在 waiting」的歌生效；正在演唱的 / 别人的 / 
   *   老数据（无 openId）会被云端拒绝。
   *
   * ⚠️ 本地模式不支持撤回（本机数据无云端归属记录）→ 直接报错提示，
   *   不要让页面误以为撤回了。
   */
  retract(id) {
    if (USE_REMOTE) return request(P.cancel, { method: 'POST', data: { id } });
    if (cloudAvailable()) {
      // ★ 禁止降级到本地 —— 撤回必须由云端裁决归属，
      //   本地兜底会造成「界面撤了、云端还在」的状态分裂。
      return callFunction('retract', { id });
    }
    return Promise.reject(new Error('未连接云端，无法撤回点歌'));
  },

  /**
   * 调整队列顺序（仅主控机）
   * @param {String} id     点歌 id
   * @param {String} action 'up' | 'down' | 'top' | 'bottom' | 'to'
   * @param {Number} to     目标位置（action='to' 时传，从 1 开始）
   */
  reorder(id, action, to) {
    if (USE_REMOTE) return request(P.reorder, { method: 'POST', data: { id, action, to } });
    if (cloudAvailable()) {
      return cloudCall('reorder', { id, action, to }, () => store.reorder(id, action, to));
    }
    return api.callLocal(() => store.reorder(id, action, to));
  },

  /**
   * 开始排麦（仅主控机）
   * 打开后观众才能提交点歌。
   */
  openQueue() {
    if (USE_REMOTE) return request(P.openQueue, { method: 'POST' });
    if (cloudAvailable()) return cloudCall('openQueue', {}, () => store.openQueue());
    return Promise.resolve(store.openQueue());
  },

  /**
   * 结束排麦（仅主控机）
   * ⚠️ 只拦新提交，不清空已有队列。
   */
  closeQueue() {
    if (USE_REMOTE) return request(P.closeQueue, { method: 'POST' });
    if (cloudAvailable()) return cloudCall('closeQueue', {}, () => store.closeQueue());
    return Promise.resolve(store.closeQueue());
  },

  /**
 * 开始新的一场（仅主控机）
 * 清空当前演唱、等待队列与历史，排麦复位为未开始，序号归零。
 */
  startNewSession(keepDemo) {
    if (USE_REMOTE) return request(P.startNewSession, { method: 'POST', data: { keepDemo: !!keepDemo } });
    if (cloudAvailable()) return cloudCall('startNewSession', { keepDemo: !!keepDemo }, () => store.startNewSession(keepDemo));
    return Promise.resolve(store.startNewSession(keepDemo));
  },

  /** 当前是否接受点歌 */
  isOpen() {
    if (cloudAvailable()) {
      return api.list().then((d) => d.open !== false).catch(() => true);
    }
    return Promise.resolve(store.isOpen());
  },

  /**
   * 订阅队列变化（含本页操作与其他端操作）
   * @returns {Function} 取消订阅
   */
  subscribe(fn) {
    return bus.on('queue:change', fn);
  },

  /**
   * 启动轮询，模拟实时推送。
   * 真实后端可换成 WebSocket / SSE：只要在 onMessage 里调 fn(list) 即可。
   * @returns {Function} 停止轮询
   */
  /**
   * 轮询
   * ------------------------------------------------------------------
   * ★ 连续失败会**熔断**（降低频率），而不是每 1.5 秒刷一次错误。
   *   云端挂掉时，原来会一直打「云调用失败，已退回本地数据」，
   *   控制台瞬间被刷满，真正的错误反而被淹没。
   *   现在连续失败 3 次就降频，并广播一次「云端不可用」。
   *
   * ⚠️ 熔断**不等于停机**（2026-10-22 修复）：
   *   旧实现连续失败 3 次后 `stopped = true`，
   *   之后每次 tick 都在第一行 return → **轮询永久停止**。
   *   云端恢复后看板再也不更新（要退出页面重进才恢复），
   *   而这恰恰是活动进行中最糟糕的时刻 ——
   *   主控以为看板「没反应」，以为歌不见了，重复点「下一首」反而会跳歌。
   *
   *   → 改成指数退避重试：5s → 10s → 20s → 30s（封顶），
   *     成功一次就恢复原频率，并广播「已恢复」。
   */
  startPolling(fn, interval) {
    let fails = 0;
    let stopped = false;
    let degradedNotified = false;
    const baseInterval = interval || config.pollInterval;
    let currentInterval = baseInterval;
    let timer = null;

    // 恢复广播（与降级广播配对，页面可提示「已重新连接」）
    const emitRecovered = () => {
      recoveredListeners.slice().forEach((f) => {
        try { f(); } catch (e) { /* 监听器出错不能影响主流程 */ }
      });
    };

    const schedule = (ms) => {
      if (timer) clearInterval(timer);
      timer = setInterval(tick, ms);
    };

    const tick = () => {
      if (stopped) return;
      api.list().then((data) => {
        // ★ 降级返回的数据带 __degraded 标记 ——
        //   云端没通，页面显示的是本机数据（不空白，但不同步）。
        if (data && data.__degraded) {
          fails += 1;
          if (fails >= 3 && !degradedNotified) {
            degradedNotified = true;
            // 降频而不是停机：最多 30s 一次，界面不会空转刷屏
            currentInterval = Math.min(baseInterval * 20, 30000);
            schedule(currentInterval);
            emitDegraded('list', new Error('云端不可用，已退回本地数据'));
          }
        } else {
          if (degradedNotified) {
            // ★ 云端恢复了 → 回到正常频率，并通知页面
            degradedNotified = false;
            currentInterval = baseInterval;
            schedule(currentInterval);
            emitRecovered();
          }
          fails = 0;
        }
        fn(data);
      }).catch((err) => {
        fails += 1;
        if (fails >= 3 && !degradedNotified) {
          degradedNotified = true;
          currentInterval = Math.min(baseInterval * 20, 30000);
          schedule(currentInterval);
          emitDegraded('list', err);
        }
      });
    };

    tick();
    schedule(baseInterval);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  },

  /**
   * 订阅「云端降级到本机」事件
   * ⚠️ 降级时页面看起来一切正常，但数据只在本机 —— 多设备不会同步。
   *    页面应据此给出明确提示，否则永远查不出问题。
   * @returns {Function} 取消订阅
   */
  onDegraded(fn) {
    return onDegraded(fn);
  },

  /**
   * 订阅「云端已恢复」事件
   * ------------------------------------------------------------------
   * 与 onDegraded 配对：降级后云端恢复时通知一次，
   * 页面可以提示「已重新连接，多设备同步已恢复」。
   * @returns {Function} 取消订阅
   */
  onRecovered(fn) {
    recoveredListeners.push(fn);
    return () => {
      const i = recoveredListeners.indexOf(fn);
      if (i !== -1) recoveredListeners.splice(i, 1);
    };
  },

  /**
   * 查询自己是不是本场主控
   * 云端用 OPENID 判断，OPENID 唯一且不可伪造。
   * @returns {Promise<Object>} { openId, ownerState, isOwner, hasOwner }
   */
  whoami() {
    if (!cloudAvailable()) {
      return Promise.resolve({ openId: '', ownerState: 'none', isOwner: false, local: true });
    }
    return callFunction('whoami', {});
  },

  /**
   * 口令校验（云端）
   * ------------------------------------------------------------------
   * ★ 前端不持有任何明文口令，只把输入传给云端 auth 动作。
   *   返回 role: 'owner' | 'emergency' | null。
   *   role=owner 时云端已完成夺权，并返回新的 ownerToken。
   */
  verifyCode(code) {
    if (!cloudAvailable()) {
      // 本地模拟模式没有云端，演示用：直接放行为主控
      return Promise.resolve({ ok: true, local: true, role: 'owner', ownerToken: '' });
    }
    // ★ 禁止降级到本地 —— 口令必须由云端裁决
    return callFunction('auth', { code: String(code || '').trim() });
  },

  /** 应急：夺权（把主控位交给当前设备） */
  emergencyClaim(key) {
    return callFunction('emergencyClaim', { emergencyKey: String(key || '') });
  },

  /** 应急：清空主控位 */
  clearOwner(key) {
    return callFunction('clearOwner', { emergencyKey: String(key || '') });
  },

  /** 应急：修改主控口令 */
  setOwnerCode(key, newCode) {
    return callFunction('setOwnerCode', {
      emergencyKey: String(key || ''), newCode: String(newCode || '').trim()
    });
  },

  /** 应急：把主控口令重置为 8888 */
  resetOwnerCode(key) {
    return callFunction('resetOwnerCode', { emergencyKey: String(key || '') });
  }
};

module.exports = api;