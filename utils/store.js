/**
 * 本地模拟服务端（Mock Backend）
 * ------------------------------------------------------------------
 * 用 wx.setStorageSync 充当数据库，接口形态与真实后端保持一致，
 * 这样 config.api.baseUrl 一填就能无缝切到真机数据。
 *
 * 数据结构：
 * {
 *   seq: 100,                      // 自增序号，用于生成排队号
 *   open: false,                   // 排麦开关：true=接受点歌，false=已结束（默认关闭）
 *   openSince: 0,                  // 本次开始排麦的时间（未开始为 0）
 *   closedAt: 0,                   // 最近一次结束排麦的时间
 *   current: { ...item } | null,   // 当前正在演唱
 *   waiting: [ ...item ],          // 等待队列（按提交时间升序）
 *   history: [ ...item ]           // 已完成 / 已取消
 * }
 * item = { id, song, artist, nickname, message, createdAt, startedAt, finishedAt, status }
 * status: waiting | playing | done | canceled
 *
 * ★ 排麦开关（open）——
 *   **默认关闭**：只有主控机点「开始排麦」打开，观众才能提交。
 *   理由：现场大多是「人先到齐、乐队准备好」才开收，
 *        默认开启会让观众在演出开始前就堆一队列白等的歌。
 *        「安全默认」也意味着误开小程序不会造成意外影响。
 *
 *   点「结束排麦」关闭，观众端立刻变为不可提交状态。
 *   ⚠️ 关闭状态只拦新提交，**不清空已有队列** ——
 *      结束时可能还有歌没唱完，看板仍需能继续「下一首」。
 *      需要清数据请清 Storage，或改 config 后重新编译。
 */
const config = require('../config/index');
const bus = require('./bus');
const auth = require('./auth');

const KEY = config.storageKeys.queue;

/**
 * 「本机提交过的点歌 id 列表」的读取器
 * ------------------------------------------------------------------
 * ★ 「每人限点一首」在本地模式下的判定依据。
 *
 * 云端靠 OPENID（服务端注入、不可伪造）；本地模式没有 OPENID，
 * 但有**本机存储的点歌 id 列表**（app.js 的 globalData.mineIds，
 * 持久化在 config.storageKeys.mine）—— 效果等价：
 * 「这个 id 是我点的」⇒「这首占的是我的名额」。
 *
 * ⚠️ 用注入而不是直接 require('./app')：
 *   app.js → api.js → store.js 是一条已有的引用链，
 *   store 再 require app 就是**循环依赖**（app 尚未初始化完就被用到）。
 *   → 由 app.js 在启动时把自己的读取器塞进来（见 setMineReader）。
 */
let mineReader = null;

/** 注册「本机点歌 id 列表」的读取器（由 app.js 调用） */
function setMineReader(fn) {
  mineReader = typeof fn === 'function' ? fn : null;
}

/** 读本机点歌 id 列表；拿不到就返回空数组（不拦任何人） */
function readMineIds() {
  if (!mineReader) return [];
  try {
    const list = mineReader();
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

/**
 * 「本机是否主控」的覆盖值
 * ⚠️ null = 不覆盖（走 auth.isOwner() 的真实判定）
 *   ���供测试显式声明身份，避免测试依赖 auth 的 Storage 副作用。
 */
let ownerOverride = null;

/* ------------------------------------------------------------------ */
/* 权限守卫                                                            */
/* ------------------------------------------------------------------ */
/**
 * 写操作权限校验 ★ 只有主控能改队列 ★
 * ------------------------------------------------------------------
 * 业务口径（2026-10-22 明确）：**乐手不能叫号，只有主控能叫**。
 *
 * 为什么本地模式也要守：
 *   本地模式是**降级兜底**（云端不通时用）。
 *   如果本地不校验，那么：
 *     · 云端模式：乐手点「下一首」→ 被云端拒绝 → 弹「只有主控可以操作」
 *     · 降级模式：乐手点「下一首」→ **真的能叫号**
 *   同一操作两种模式行为相反，联调时极易误判为「偶发」，
 *   现场更是「有时能叫有时不能」，没法解释。
 *   → 本地也守，云端才是唯一的最终边界。
 *
 * 判定用 auth.isOwner()（本机是否被标记为主控手机），
 * 与前端 admin.js 的 isOwner 是同一个来源。
 *
 * @returns {Boolean} true = 有权限
 */
function canWrite() {
  // ★ 显式覆盖优先（测试与特殊场景用）。
  //   null/undefined = 不覆盖，走正常判定。
  if (ownerOverride !== null) return !!ownerOverride;
  try {
    return auth.isOwner();
  } catch (e) {
    // auth 还没准备好（极端情况）→ 保守拒绝
    return false;
  }
}

/**
 * 覆盖「本机是否主控」的判定
 * ------------------------------------------------------------------
 * ⚠️ 只给测试和明确的降级场景用，不要在业务代码里调用。
 *   传 null 恢复默认（走 auth.isOwner()）。
 * @param {Boolean|null} v true=视为主控，false=视为乐手，null=恢复默认
 */
function setOwnerOverride(v) {
  ownerOverride = (v === null || v === undefined) ? null : !!v;
  return ownerOverride;
}

/** 当前是否处于「主控覆盖」状态（供自检用） */
function isOwnerOverridden() {
  return ownerOverride !== null;
}

/**
 * 构造一个「只有主控可以操作」的错误
 * 与云端返回的 notOwner 语义一致，页面可以统一处理。
 */
function notOwnerError(actionName) {
  const err = new Error('「' + actionName + '」只有本场主控可以操作');
  err.business = true;
  err.notOwner = true;
  return err;
}

/* ------------------------------------------------------------------ */
/* 读写                                                                */
/* ------------------------------------------------------------------ */

function read() {
  let data = wx.getStorageSync(KEY);
  if (!data || typeof data !== 'object') {
    data = seed();
    write(data);
    return data;
  }

  // ⚠️ waiting 和 history 都要校验。
  //    以前只校验 waiting，导致 history 被写成对象时
  //    decorate() 里的 history.slice 直接抛 "is not a function"（真机白屏）。
  if (!Array.isArray(data.waiting)) {
    data = seed();
    write(data);
    return data;
  }
  if (!Array.isArray(data.history)) data.history = [];

  // 老版本数据没有 open 字段 → 按「默认关闭」处理。
  // 升级不会误把正在进行的排麦打开，观众需由主控机重新开启。
  if (typeof data.open !== 'boolean') data.open = false;
  if (typeof data.openSince !== 'number') data.openSince = 0;
  // 补 0 而非 Date.now()：老数据从没开过门，不该显示成「已结束」
  if (typeof data.closedAt !== 'number') data.closedAt = 0;
  // seq 被写成字符串时，+=1 会变成字符串拼接（'9'+1='91'）。
  // 这里转回数字，保留原值，不要重置成 0 —— 否则观众排队号会突然从头开始。
  if (typeof data.seq !== 'number' || !isFinite(data.seq)) {
    const n = parseInt(data.seq, 10);
    data.seq = isFinite(n) && n >= 0 ? n : data.waiting.length;
  }

  return data;
}

function write(data) {
  wx.setStorageSync(KEY, data);
  bus.emit('queue:change', data);
  return data;
}

/* ------------------------------------------------------------------ */
/* 初始数据                                                            */
/* ------------------------------------------------------------------ */

/**
 * 空场：一首歌都没有，等观众真实点歌
 * 正式活动用这个（config.seed.demoData = false 时）
 */
function emptySeed() {
  const now = Date.now();
  return {
    seq: 0,
    /**
     * ★ 默认**开启**排麦（2026-10-22 提审前调整）
     *   与云端 `emptySeed()` 保持一致 ——
     *   否则降级模式下观众会看到全灰表单，而云端模式能正常提交，
     *   同一功能两种表现，联调时根本分不清是网络问题还是逻辑问题。
     *   主控随时可以「结束排麦」关门。
     */
    open: true,
    openSince: now,
    /** 0 = 从未开过门（文案显示「排麦还没开始」） */
    closedAt: 0,
    current: null,
    waiting: [],
    history: []
  };
}

/**
 * 示例数据：一首正在唱 + 四首排队 + 一首已完成
 * 提审时用这个（config.seed.demoData = true 时），
 * 让审核员一打开就能看到完整效果。
 */
function demoSeed() {
  const now = Date.now();
  const base = now - 8 * 60 * 1000;
  const mk = (song, artist, nickname, message, offsetMin, status) => ({
    id: 'seed_' + Math.random().toString(36).slice(2, 9),
    song, artist, nickname, message,
    status,
    createdAt: base + offsetMin * 60 * 1000,
    startedAt: status === 'playing' ? now - 2 * 60 * 1000 : 0,
    finishedAt: status === 'done' ? now - 5 * 60 * 1000 : 0
  });

  return {
    seq: 6,
    open: false,
    openSince: 0,
    closedAt: 0,
    current: mk('海阔天空', 'Beyond', '阿强', '想听现场版的吉他 Solo！', 1, 'playing'),
    waiting: [
      mk('突然的自我', '伍佰', '小美', '', 2, 'waiting'),
      mk('晴天', '周杰伦', '大鹏', '麻烦 drummer 打个伴奏', 4, 'waiting'),
      mk('光辉岁月', 'Beyond', '阿强', '', 6, 'waiting'),
      mk('平凡之路', '朴树', '林同学', '', 7, 'waiting')
    ],
    history: [
      Object.assign(mk('晴天', '周杰伦', '老王', '谢谢乐队！', -6, 'done'), {
        id: 'seed_done_1', startedAt: now - 14 * 60 * 1000, finishedAt: now - 9 * 60 * 1000
      })
    ]
  };
}

/**
 * 按配置决定用哪份初始数据
 * ------------------------------------------------------------------
 * ★ 启用云开发时**一律用空场**，即使 demoData 是 true。
 *
 *   原因：本地队列只是「云端挂掉时的降级兜底」。
 *   如果降级时灌进 5 首示例数据，操作员会看到一份假队列，
 *   还以为歌「不见了」或云端数据丢了 —— 比空白更迷惑。
 *
 *   示例数据只在**纯本地模式**下有意义（没有云端时的演示）。
 */
function seed() {
  const cloudOn = !!(config.cloud && config.cloud.envId);
  if (cloudOn) return emptySeed();
  return config.seed && config.seed.demoData ? demoSeed() : emptySeed();
}

/* ------------------------------------------------------------------ */
/* 排麦开关                                                            */
/* ------------------------------------------------------------------ */

/** 当前是否接受点歌 */
function isOpen() {
  return read().open !== false;
}

/**
 * 开始排麦
 * @returns {Object} { ok, data }
 */
function openQueue() {
  const data = read();
  if (data.open === true) {
    return { ok: true, unchanged: true, data: decorate(data) };
  }
  data.open = true;
  data.openSince = Date.now();
  return { ok: true, data: decorate(write(data)) };
}

/**
 * 结束排麦
 * ⚠️ 只关闭新提交，不动已有队列。
 * @returns {Object} { ok, data }
 */
function closeQueue() {
  const data = read();
  if (data.open === false) {
    return { ok: true, unchanged: true, data: decorate(data) };
  }
  data.open = false;
  data.closedAt = Date.now();
  return { ok: true, data: decorate(write(data)) };
}

/**
 * 开始新的一场（仅主控机）
 * ------------------------------------------------------------------
 * 每场活动结束后清空舞台，为下一场做准备。
 * 这是**真实运营需求**（不是调试功能），所以保留在正式版里：
 *  · 清空当前演唱与等待队列
 *  · 排麦开关复位为「未开始」，需要主控机重新点「开始排麦」
 *  · 历史记录一并清空 —— 上一场的歌不该留到下一场
 *  · 排队号（seq）归零，下一场从 1 重新开始
 *
 * @param {Boolean} keepDemo 传 true 时灌入示例数据（供内部演示）
 * @returns {Object} { ok, data, cleared }
 */
function startNewSession(keepDemo) {
  const before = read();
  const cleared = {
    current: !!before.current,
    waiting: before.waiting.length,
    history: before.history.length
  };

  const fresh = seed();
  if (!keepDemo) {
    // 正式开新场：一定是空的，不带示例数据
    fresh.seq = 0;
    fresh.current = null;
    fresh.waiting = [];
    fresh.history = [];
  }

  return {
    ok: true,
    cleared,
    data: decorate(write(fresh))
  };
}

/* ------------------------------------------------------------------ */
/* 接口实现                                                            */
/* ------------------------------------------------------------------ */

/**
 * 查找「本机」本场已占用的那一个名额
 * ------------------------------------------------------------------
 * ★ 本地版「每人限点一首」的判定核心，规则与云端 findTakenSlot 完全一致：
 *   占用 = current（正在唱）/ waiting（排队中）/ history（已唱完 done）
 *   不占用 = canceled（已撤回 / 已取消）
 *
 * ⚠️ 老数据没有 openId 概念，本地靠 id 列表匹配：
 *   只有「出现在本机点歌记录里」的条目才算本机的歌。
 *   读不到记录（没注入 reader）→ 一律不拦，宁可放过也不误杀。
 */
function findTakenSlot(data) {
  const ids = readMineIds();
  if (!ids.length) return null;

  const isMine = (it) => it && ids.indexOf(it.id) > -1 && it.status !== 'canceled';

  if (isMine(data.current)) return data.current;
  const inWaiting = (data.waiting || []).find(isMine);
  if (inWaiting) return inWaiting;
  const inHistory = (data.history || []).find(isMine);
  if (inHistory) return inHistory;
  return null;
}

/**
 * 提交点歌
 * 排麦已关闭时抛错（err.closed = true），
 * 与云端「业务拒绝」行为一致，页面只需一种处理方式。
 */
function submit(payload) {
  // ⚠️ 解构前先兜住 null/undefined：
  //    以前直接写 function submit({...})，传 null 会抛
  //    "Cannot destructure property 'song' of null"（真机上报白屏）
  const p = payload || {};
  const data = read();

  if (data.open === false) {
    const err = new Error('排麦已结束，暂时不能点歌');
    err.closed = true;
    throw err;
  }

  // ★★ 每人限点一首（与云端同一规则）★★
  //   云端用 OPENID 判定，本地用「本机点歌 id 列表」判定 —— 效果等价。
  //   ⚠️ 规则必须与云端**完全一致**，否则两种模式行为不同：
  //     本地能连点、云端被拒 → 联调时以为是「偶发」，现场没法解释。
  const taken = findTakenSlot(data);
  if (taken) {
    const err = new Error('每人只能点一首《' + (taken.song || '这首歌') + '》，你已经点过了');
    err.business = true;
    // ★ onePerPerson 标记：前端靠它给出「你已点过歌」的专门提示
    err.onePerPerson = true;
    err.mySong = taken.song || '';
    throw err;
  }

  // 统一转字符串、去空白、按配置限长。
  // 页面层有 maxlength，但云端调用 / 扫码等路径可能不经过页面，
  // 在数据层再兜一次，避免超长内容写进存储。
  const lim = config.fieldLimits || { song: 30, artist: 30, nickname: 16, message: 50 };
  const str = (v, key) => (v === undefined || v === null ? '' : String(v).trim())
    .slice(0, lim[key] || 100);

  const item = {
    id: 'q_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    song: str(p.song, 'song'),
    artist: str(p.artist, 'artist'),
    nickname: str(p.nickname, 'nickname'),
    message: str(p.message, 'message'),
    status: 'waiting',
    createdAt: Date.now(),
    startedAt: 0,
    finishedAt: 0
  };
  data.seq += 1;
  data.waiting.push(item);
  write(data);

  return {
    ok: true,
    id: item.id,
    seq: data.seq,
    position: data.waiting.length,
    ahead: Math.max(0, data.waiting.length - 1),
    item: decorate(data).waiting.find((w) => w.id === item.id)
  };
}

/** 取完整列表（含计算好的序号、等待人数） */
function list() {
  return decorate(read());
}

/** 下一首：当前归档为已完成，队首转为正在演唱 */
function advance() {
  // ★ 只有主控能叫号（乐手只能看）—— 口径见文件头 canWrite()
  if (!canWrite()) throw notOwnerError('下一首');
  const data = read();
  if (!data.waiting.length) return decorate(data);

  if (data.current) {
    data.current.status = 'done';
    data.current.finishedAt = Date.now();
    data.history.unshift(data.current);
    data.current = null;
  }

  const next = data.waiting.shift();
  next.status = 'playing';
  next.startedAt = Date.now();
  data.current = next;

  return decorate(write(data));
}

/** 完成当前演唱 */
function finish() {
  // ★ 只有主控能叫号（乐手只能看）
  if (!canWrite()) throw notOwnerError('完成演唱');
  const data = read();
  if (!data.current) return decorate(data);

  data.current.status = 'done';
  data.current.finishedAt = Date.now();
  data.history.unshift(data.current);
  data.current = null;

  return decorate(write(data));
}

/** 取消 / 删除（当前演唱中不允许取消） */
function cancel(id) {
  // ★ 只有主控能取消（乐手只能看）
  if (!canWrite()) throw notOwnerError('取消点歌');
  const data = read();
  if (data.current && data.current.id === id) {
    return { ok: false, message: '正在演唱中，无法取消' };
  }
  const i = data.waiting.findIndex((w) => w.id === id);
  if (i > -1) {
    data.waiting[i].status = 'canceled';
    data.waiting[i].finishedAt = Date.now();
    data.history.unshift(data.waiting.splice(i, 1)[0]);
    return { ok: true, list: decorate(write(data)) };
  }
  return { ok: false, message: '未找到该记录' };
}

/**
 * 调整队列顺序（仅主控机可用）
 * @param {String} id       要移动的点歌 id
 * @param {String} action   'up' 上移一位 | 'down' 下移一位
 *                        | 'top' 置顶     | 'bottom' 移到底
 *                        | 'to' 移到第 N 位（配合 to 参数）
 * @param {Number} to       目标位置（从 1 开始），action='to' 时必填
 */
function reorder(id, action, to) {
  // ★ 只有主控能调麦序（乐手只能看）
  if (!canWrite()) throw notOwnerError('调整顺序');
  const data = read();
  const i = data.waiting.findIndex((w) => w.id === id);
  if (i === -1) return { ok: false, message: '未找到该记录' };

  const item = data.waiting[i];
  let target = i;

  switch (action) {
    case 'up':    target = Math.max(0, i - 1); break;
    case 'down':  target = Math.min(data.waiting.length - 1, i + 1); break;
    case 'top':   target = 0; break;
    case 'bottom':target = data.waiting.length - 1; break;
    case 'to':
      target = Math.max(0, Math.min(data.waiting.length - 1, (Number(to) || 1) - 1));
      break;
    default:
      return { ok: false, message: '未知的操作：' + action };
  }

  if (target === i) {
    return { ok: true, unchanged: true, list: decorate(data) };
  }

  data.waiting.splice(i, 1);
  data.waiting.splice(target, 0, item);
  item.manualMovedAt = Date.now();

  return { ok: true, list: decorate(write(data)) };
}

/** 重置为演示数据 */
function reset() {
  return decorate(write(seed()));
}

/* ------------------------------------------------------------------ */
/* 序号 / 等待时长计算                                                 */
/* ------------------------------------------------------------------ */

function decorate(data) {
  const waiting = data.waiting.map((item, i) => {
    const position = i + 1;
    const ahead = i;
    return Object.assign({}, item, {
      position,
      ahead,
      etaMinutes: ahead * config.band.avgSongMinutes
    });
  });

  // ★★ 「本机已占用的名额」★★
  //   与云端 list 返回的 mine 字段同名同义 —— 页面不用区分数据来源。
  //   ⚠️ findTakenSlot 查的是**完整的** data.history（不是下面的 slice(0,30)），
  //     否则「已唱完的那首」排在第 31 条之后时会被漏判 → 观众能绕过限制。
  const taken = findTakenSlot(data);

  return {
    /** 排麦开关：false = 已结束，观众不能点歌 */
    open: data.open !== false,
    openSince: data.openSince || 0,
    closedAt: data.closedAt || 0,
    current: data.current
      ? Object.assign({}, data.current, { position: 0, ahead: 0, etaMinutes: 0 })
      : null,
    waiting,
    history: data.history.slice(0, 30),
    total: data.seq,
    /**
     * 本机本场已点的那首歌（没有则不返回这个字段）
     * ⚠️ 只含**本机自己的**歌，不会泄露别人的点歌。
     */
    mine: taken ? {
      id: taken.id,
      song: taken.song || '',
      artist: taken.artist || '',
      status: taken.status || 'waiting'
    } : undefined,
    serverTime: Date.now()
  };
}

module.exports = {
  submit, list, advance, finish, cancel, reorder, reset,
  openQueue, closeQueue, isOpen,
  startNewSession, seed,
  // 权限相关（供测试显式声明身份）
  setOwnerOverride, isOwnerOverridden,
  // 「每人限点一首」：由 app.js 注入本机点歌 id 列表的读取器
  setMineReader
};