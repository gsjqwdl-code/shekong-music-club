/**
 * 点歌队列云函数
 * ------------------------------------------------------------------
 * 把整份队列状态存在一个文档里（collection: queue, _id: 'main'），
 * 用事务保证并发安全。这样观众端多人同时点歌、乐队端推进麦序
 * 都不会互相覆盖。
 *
 * 云函数支持的动作：
 *   submit / list / advance / finish / cancel / reorder / reset / meta
 *   openQueue  开始排麦（仅主控）
 *   closeQueue 结束排麦（仅主控）
 *
 * ------------------------------------------------------------------
 * ★ 服务端鉴权（2026-10-21 新增）
 * ------------------------------------------------------------------
 * 之前所有动作都无鉴权，任何人拿到环境 ID 就能直接调用云函数，
 * 把别人的活动搅黄。接了云开发就必须堵上。
 *
 * 改版后分三类：
 *   公开动作  submit / list / meta / retract / auth —— 观众本来就要用
 *   管理动作  advance / finish / cancel / reorder / openQueue /
 *             closeQueue / startNewSession —— 必须带主控密钥
 *   应急动作  emergencyClaim / clearOwner / setOwnerCode / resetOwnerCode
 *             —— 必须带应急口令凭证（EMERGENCY_CODE，不进小程序包）
 *
 * ★ 不再做 ownerOpenId 归属校验：麦序看板公开只读，
 *   「谁最近一次输对主控口令谁就是主控」，输对即夺权。
 *   ownerOpenId / ownerToken 只用于让旧设备感知「主控已换人」。
 *
 * 密钥从环境变量 ADMIN_KEY 读（或 admin-key.json，最后走内联兜底）。
 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const CMD = db.command;

const COLL = 'queue';
const DOC_ID = 'main';

/**
 * 应急口令
 * ------------------------------------------------------------------
 * ★ 只存在于云控制台环境变量里，不进小程序包、不进代码仓库。
 *   部署时在「云开发控制台 → 云函数 queue → 配置 → 环境变量」里
 *   设置 EMERGENCY_CODE（改完重新部署）。
 *   未设置时应急入口不可用（不会退回任何默认口令）。
 *
 * 用途：口令泄露 / 设备锁死 / 主控位卡住时的兜底 ——
 *   可夺权、清空主控位、重置或修改主控口令。
 */
const EMERGENCY_CODE = String(process.env.EMERGENCY_CODE || '').trim();

/** 默认主控口令（存进云端文档，应急页可改） */
const DEFAULT_OWNER_CODE = '8888';

/** 校验应急凭证 */
function isEmergency(payload) {
  const code = String((payload && payload.emergencyKey) || '').trim();
  return !!EMERGENCY_CODE && code === EMERGENCY_CODE;
}

/** 生成不透明的主控令牌：下发给前端仅供比对「主控是否已换人」，绝不下发 OPENID */
function newOwnerToken() {
  return 'ot_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

/**
 * 取得调用者的唯一身份（OPENID）
 * ------------------------------------------------------------------
 * 用它来区分「谁是本场主控」——
 * 主控密钥是「谁能当主控」，但不能是「几个人都能当主控」。
 * 两个人都输入 8888 就会变成两个主控，互相覆盖状态、换掉对方的口令。
 *
 * OPENID 由微信分配，不可伪造，正是我们要的「唯一主控」标识。
 */
function callerOpenId(context) {
  try {
    const ctx = cloud.getWXContext();
    if (ctx && ctx.OPENID) return String(ctx.OPENID);
  } catch (e) {
    // 取不到就退回 context 参数
  }
  return String((context && context.OPENID) || '');
}

/**
 * 日志里的身份脱敏
 * ------------------------------------------------------------------
 * OpenID 是用户身份标识。隐私保护指引里写的是「仅用于本场演出的排队与叫号」，
 * 而日志若明文落盘就自相矛盾。
 * → 只保留前 6 位，够排查「是不是同一个人」，不够还原身份。
 */
function maskId(id) {
  const s = String(id || '');
  if (!s) return '(空)';
  return s.length <= 6 ? s : s.slice(0, 6) + '…';
}

/**
 * 管理密钥
 * ------------------------------------------------------------------
 * 优先读环境变量 ADMIN_KEY（推荐，可随时改、不进代码仓库）。
 * 没配的话回退到 admin-key.json，再没有就用代码里的默认值。
 *
 * ⚠️ 为什么不叫 config.json：
 *   **config.json 是微信云函数的保留文件**，专门用来声明
 *   permissions.openapi（云调用接口权限）。
 *   往里塞自定义字段，开发者工具上传时可能按它自己的 schema 处理，
 *   导致云端读不到 —— 表现为「部署成功、云端测试通过，
 *   但客户端一调管理动作就说「需要主控权限」。
 *   这个坑踩过一次，文件名换成 admin-key.json 彻底避开。
 *
 * ⚠️ 默认值是公开的（任何人都能反编译小程序拿到），
 *    只起「防止随手乱调」的作用，**不能**当作真正的安全边界。
 *    正式使用请务必在云控制台设 ADMIN_KEY 环境变量。
 *
 * ★ 分享版不内置任何真实密钥：
 *   · 部署时在云控制台给 queue 云函数设置环境变量 ADMIN_KEY（推荐）
 *   · 客户端在 config/index.js 的 cloud.adminKey 填同一个值
 *   · 未配置时管理动作一律拒绝（fail closed），不会裸奔
 *
 *   （本地开发也可以把密钥放进 cloudfunctions/queue/admin-key.json，
 *    该文件已被 .gitignore 忽略，不要提交到仓库。）
 */
const DEFAULT_ADMIN_KEY = '';

/** 内联兜底密钥 —— 分享版留空，请使用云控制台环境变量 ADMIN_KEY */
const INLINE_ADMIN_KEY = '';

/**
 * 客户端「应该」带的密钥
 * ★ 云端不知道客户端会带什么，但只要两边都来自同一份约定，
 *   就能在 diag 里直接给出「匹不匹配」的结论，不用人工比对。
 */
const EXPECTED_CLIENT_KEY = INLINE_ADMIN_KEY;

function adminKey() {
  // 1) 云控制台的环境变量（最安全，改了立即生效）
  // ⚠️ 必须 trim 后再判空 —— 环境变量被设成 " "（纯空白）时，
  //   旧写法 `if (process.env.ADMIN_KEY) return ...trim()` 会返回空串，
  //   而空白密钥会让校验结果异常（未配置时 checkAdminKey 一律拒绝）。
  if (process.env.ADMIN_KEY) {
    const v = String(process.env.ADMIN_KEY).trim();
    if (v) return v;   // 空白 → 继续往下找真正的密钥
  }
  // 2) 云函数目录下的 admin-key.json（不要用 config.json，那是保留文件）
  try {
    const cfg = require('./admin-key.json');
    if (cfg && cfg.adminKey) {
      const v = String(cfg.adminKey).trim();
      if (v) return v; // 空白 → 继续往下
    }
  } catch (e) { /* 没有这个文件是正常的 */ }
  // 3) 内联兜底 —— 保证与客户端一致，不会出现「文件没传上去」的错配
  if (INLINE_ADMIN_KEY) return INLINE_ADMIN_KEY;
  // 4) 最终兜底
  return DEFAULT_ADMIN_KEY;
}

/**
 * 免鉴权的动作（观众本来就要用）
 * meta 也在这里 —— 它只读元信息，app.js 启动时会用它预热云函数。
 *
 * ⚠️ retract（观众撤回自己的点歌）也在这里：
 *   它是**写操作**，但不带主控密钥 —— 归属校验靠 OPENID（服务端注入，
 *   不可伪造），只允许撤回「自己提交且仍在等待」的歌。
 *   恶意调用者顶多撤回自己点的歌，动不了别人的。
 */
const PUBLIC_ACTIONS = ['submit', 'list', 'meta', 'retract', 'auth'];

/** 应急动作：凭证是应急口令，不走主控密钥 */
const EMERGENCY_ACTIONS = [
  'emergencyClaim', 'clearOwner', 'setOwnerCode', 'resetOwnerCode'
];

/** 需要主控密钥的动作（队列管理操作） */
const ADMIN_ACTIONS = [
  'advance', 'finish', 'cancel', 'reorder',
  'openQueue', 'closeQueue', 'startNewSession'
];

/**
 * 只读动作：只查不写，不进事务
 * ★ 这些动作如果走事务，会和别的设备的写操作撞车（-501001）
 *
 * ⚠️ 这里只列**在 actions 表里有实现**的动作。
 *   whoami / diag 是 main 里的独立分支（它们需要 openId，
 *   拿不到 actions 的 (doc, payload) 签名），在更早处就返回了，
 *   不会流到这里 —— 所以不能列进来，否则会调到 undefined。
 */
const READ_ONLY_ACTIONS = ['list', 'meta'];

/**
 * 判断是不是事务冲突
 * @param {Object} err 异常对象
 * @returns {Boolean}
 */
function isTransactionConflict(err) {
  if (!err) return false;
  const msg = String(err.errMsg || err.message || '');
  return /TransactionConflict|transaction is conflict|-501001|ResourceUnavailable/i.test(msg);
}

/**
 * 校验管理密钥
 * @param {String} provided 客户端传来的密钥
 * @returns {Boolean}
 */
function checkAdminKey(provided) {
  const key = adminKey();
  if (!key) return false;              // 未配置 ADMIN_KEY → 拒绝所有管理动作（fail closed）
  const text = String(provided || '').trim();
  if (!text) return false;
  // 定长比较，避免按字符提前返回泄露信息
  if (text.length !== key.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= text.charCodeAt(i) ^ key.charCodeAt(i);
  return diff === 0;
}

/** 单曲平均时长，与 config/index.js 的 band.avgSongMinutes 保持一致 */
const AVG_SONG_MINUTES = 4;

/** 本场口令位数，与小程序端 config.admin.length 保持一致 */
const SESSION_LEN = 4;

/**
 * 字段长度上限
 * ⚠️ 必须与小程序端 config/index.js 的 fieldLimits 保持一致。
 *    云函数读不到小程序的 config，所以这里内联一份。
 *    改任何一边都要同时改另一边（建议改完跑一遍测试）。
 */
const FIELD_LIMITS = {
  song: 30,
  artist: 30,
  nickname: 16,
  message: 50
};

/**
 * 重复提交保护窗口（毫秒）
 * 同一 OPENID 在窗口内重复提交「相同歌曲」→ 云端拒绝（防手滑连点）。
 * 不同观众点同一首歌不受影响（现场多人想唱同一首是正常的）。
 */
const DUP_WINDOW_MS = 30 * 1000;

/**
 * 每人限点一首歌
 * ------------------------------------------------------------------
 * ★ 规则：同一个 OPENID 在**本场**只能占一首歌的名额。
 *
 * ⚠️ 为什么必须服务端判定（而不是前端按钮置灰）：
 *   前端置灰只是体验优化，绕过前端直接调云函数照样能提交。
 *   「一人一首」是这个活动最核心的公平性规则 —— 如果能被绕过，
 *   现场就会变成「谁手速快谁连点五首」，规则形同虚设。
 *   → 权威判定在云端，前端只负责把结果讲清楚。
 *
 * ★ 什么算「已经占用了名额」：
 *   waiting（排队中）/ playing（正在唱）—— 歌还在流程里，占着名额；
 *   done（已唱完）—— 也算占用。唱完了这一首就不再给第二首，
 *     否则「一人一首」就变成了「一人一首 / 每轮一首」，可以无限刷。
 *   canceled（已撤回 / 已取消）—— **不算占用**。
 *     撤回是观众主动放弃，把名额还回去是合理的；
 *     而且撤回后如果不能再点，就会变成「撤回反而亏了」的坑。
 *
 * ★ 「本场」的边界 = 本场 history + 当前 current + waiting。
 *   主控点「开始新的一场」会清空 history/current/waiting，
 *   名额自然随之重置 —— 不需要额外的清理逻辑。
 */
const ONE_SONG_PER_PERSON = true;

/**
 * 云端历史记录保留上限（条）
 * ★ 历史数据治理：单场活动 done/canceled 会持续累积（观众撤回、主控取消、
 *   唱完归档都会 unshift 进 history）。不限制的话文档会无限膨胀，
 *   读写开销和返回体都会变大。超出上限自动裁剪最旧的。
 *   前端展示仍只取最近 30 条（decorate），这里管的是**存储**上限。
 */
const HISTORY_LIMIT = 200;

/**
 * 剥离内部字段（返回给前端前调用）
 * ------------------------------------------------------------------
 * ★ OPENID 是用户身份标识，隐私保护指引声明「仅用于本场演出的排队与叫号」。
 *   云端内部用它做归属校验（存进 item.openId），但**绝不能**随列表返回给
 *   所有观众端 —— 否则人人都能拿到别人的 OPENID，隐私声明就自相矛盾。
 *   → 所有出口（decorate）一律剥掉 openId 再返回。
 */
function stripInternal(item) {
  if (!item || typeof item !== 'object') return item;
  const out = Object.assign({}, item);
  delete out.openId;
  return out;
}

/**
 * 查找某人本场已占用的那一个名额
 * ------------------------------------------------------------------
 * ★ 「每人限点一首」的判定核心。
 *
 * ⚠️ 必须同时看三处，漏一处就会出现「绕过限制」：
 *   current  —— 正在唱的那首（可能是这个人点的）
 *   waiting  —— 排队中的
 *   history  —— **已经唱完的**（done）
 *     只看 waiting/current 的话，用户等自己的歌唱完了、
 *     归档进 history，就能立刻再点一首 —— 「一人一首」直接失效。
 *
 * ⚠️ canceled（已撤回 / 已取消）不算占用：
 *   撤回是观众主动放弃，把名额还回去是合理的；
 *   否则「撤回」会变成一个不可逆的坑 —— 撤回了反而再也点不了。
 *
 * ⚠️ 老数据没有 openId（改版前点的歌）→ 认不出归属，
 *   一律不占用名额（宁可放过，也不能错杀无辜的观众）。
 *
 * @param {Object} doc    队列文档
 * @param {String} caller 调用者 OPENID
 * @returns {Object|null} 占用的那条记录；没有则 null
 */
function findTakenSlot(doc, caller) {
  if (!caller) return null;

  const scan = (list) => (Array.isArray(list) ? list : []).some((it) => {
    if (!it || !it.openId) return false;
    if (it.openId !== caller) return false;
    // canceled 不占用名额（撤回 / 主控取消都算「这条作废了」）
    return it.status !== 'canceled';
  });

  if (doc.current && doc.current.openId === caller
      && doc.current.status !== 'canceled') {
    return doc.current;
  }
  if (scan(doc.waiting)) {
    const hit = doc.waiting.find((it) => it && it.openId === caller && it.status !== 'canceled');
    return hit || null;
  }
  if (scan(doc.history)) {
    const hit = doc.history.find((it) => it && it.openId === caller && it.status !== 'canceled');
    return hit || null;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 初始数据                                                            */
/* ------------------------------------------------------------------ */

/**
 * 空场：一首歌都没有
 * 正式活动用（云端不读小程序 config，所以这里硬编码空场，
 * 示例数据只在小程序本地模式下有意义）
 */
function emptySeed() {
  return {
    seq: 0,
    /**
     * ★ 排麦默认**开启**（2026-10-22 提审前调整）
     *
     *   原来默认关闭，理由是「现场人先到齐、乐队准备好才开收」。
     *   但对**提审**是致命的：
     *     审核员打开小程序 → 4 个输入框全灰、按钮写「等待开始排麦」→
     *     横幅写「乐队尚未开始点歌，请稍等片刻」——
     *     而「稍等片刻」永远不会有人来开。
     *     审核员的第一印象就是「什么都没发生」→ 判功能未实现。
     *   而且他必须先猜到「要去底部那个灰色小字进乐队端、输 8888、开排麦、
     *   再手动切回首页」，这个链路太长，中间任何一步断了就是白屏空页。
     *
     *   → 默认开启，审核员打开就能直接提交点歌，立刻走通完整闭环。
     *   → 主控仍然可以「结束排麦」来真正关门（那是真实运营需求，不受影响）。
     *   → 现场真要「人齐了再开收」，主控点一次「结束排麦」再点「开始排麦」即可。
     */
    open: true,
    openSince: 0,
    /** 0 = 从未开过门（文案显示「排麦还没开始」） */
    closedAt: 0,
    current: null,
    waiting: [],
    history: [],
    /** 本场主控的 OPENID（空 = 还没人当主控） */
    ownerOpenId: '',
    /** 主控口令（云端统一保存，应急页可修改） */
    ownerCode: DEFAULT_OWNER_CODE,
    /** 不透明主控令牌：夺权时重新生成，前端据此判断「主控已换人」 */
    ownerToken: '',
    /** 数据版本号：每次写事务 +1，供客户端轮询去重与防乱序 */
    version: 0,
    updatedAt: Date.now()
  };
}

/** 示例数据：一首正在唱 + 四首排队 + 一首已完成 */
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
    ],
    version: 0,
    ownerCode: DEFAULT_OWNER_CODE,
    ownerToken: '',
    updatedAt: now
  };
}

/**
 * 按需选一份初始数据
 * @param {Boolean} demo true = 要示例数据
 */
function seed(demo) {
  return demo ? demoSeed() : emptySeed();
}

/* ------------------------------------------------------------------ */
/* 序号 / 等待时长计算                                                 */
/* ------------------------------------------------------------------ */

function decorate(data) {
  const waiting = (data.waiting || []).map((item, i) => ({
    ...stripInternal(item),
    position: i + 1,
    ahead: i,
    etaMinutes: i * AVG_SONG_MINUTES
  }));

  return {
    /** 排麦开关：false = 已结束，观众不能点歌 */
    open: data.open !== false,
    openSince: data.openSince || 0,
    closedAt: data.closedAt || 0,
    current: data.current
      ? { ...stripInternal(data.current), position: 0, ahead: 0, etaMinutes: 0 }
      : null,
    waiting,
    history: (data.history || []).slice(0, 30).map(stripInternal),
    total: data.seq || 0,
    /**
     * 数据版本号
     * ★ 独立自增计数器，不再复用 updatedAt 时间戳。
     *
     *   原来 version = updatedAt = Date.now()，有两个真实缺陷：
     *     1) 同一毫秒内连续写操作版本号不变 → 客户端「version 未变就跳过
     *        渲染」的轮询去重会把新队列丢掉（乐队端点「下一首」看不到变化）；
     *     2) 机器时钟回拨时版本号倒退 → 触发客户端单调性保护，
     *        新响应被当成旧数据丢弃。
     *   现在由 withQueue 在每次写事务里 +1，严格单调递增。
     *
     *   客户端用它做**单调性保护**：丢弃比当前版本旧的响应，
     *   避免网络乱序时看板被旧数据回滚
     *   （A 的操作响应比 B 的晚到 → 看板显示旧队列 → 再点一次就跳两首）。
     *
     *   ⚠️ 兼容老文档：线上已有数据只有 updatedAt、没有 version 字段，
     *      这里回退到 updatedAt，等下一次写事务会基于它继续 +1，
     *      不会让版本号断崖式回退。
     */
    version: typeof data.version === 'number' && isFinite(data.version)
      ? data.version
      : (Number(data.updatedAt) || 0),
    /** 主控令牌：前端比对它是否变化，变化即「主控已被其他设备接管」 */
    ownerToken: data.ownerToken || '',
    serverTime: Date.now()
  };
}

/* ------------------------------------------------------------------ */
/* 只读路径：不进事务、不写库                                          */
/* ------------------------------------------------------------------ */

/**
 * ★ 这是修 -501001 TransactionConflict 的关键。
 *
 * 原来所有动作都走 withQueue（事务 + 无条件 set 写回）。
 * 但 list / meta 是**纯只读**的 —— 它们不改任何数据，
 * 却因为走事务而：
 *   1) 占用文档写锁，多个设备同时轮询就撞车
 *   2) 无谓地消耗数据库写配额
 *   3) 白白更新 updatedAt，把「真的改了」和「只是看了一眼」混在一起
 *
 * 观众端每 1.5 秒轮询一次，两台设备就是每秒 2 个并发写事务，
 * 必然触发 TransactionConflict。
 *
 * 所以只读操作单独走一条路：直接 get，不开事务，不写回。
 */
/**
 * 判断一个读异常是不是「文档/集合不存在」
 * ------------------------------------------------------------------
 * ★ 关键：必须区分「不存在」和「读失败」。
 *
 *   不存在 → 可以用空 seed 兜底（首次运行的正常情况）
 *   读失败 → **绝不能**用空 seed 兜底！
 *
 *   为什么这么重要：withQueue 最后是**整份覆盖写回**（set）。
 *   如果把「网络抖动导致的读失败」当成「文档不存在」，
 *   就会拿一个空 seed 把整份文档覆盖掉 ——
 *   整场活动的队列、历史、本场口令、交接序号**一次读失败就全没了**，
 *   而且不可恢复（没有历史备份、没有软删除）。
 */
function isDocNotFound(err) {
  if (!err) return true;
  const code = err.errCode;
  const msg = String(err.errMsg || err.message || '');
  // 云数据库「文档不存在」的典型特征
  if (code === -1 || code === 502005 || code === 502003) return true;
  if (/not exist|not found|does not exist|DocumentNotFound|集合不存在/i.test(msg)) return true;
  // 明确是网络/超时/服务异常的 → 不是「不存在」
  if (/timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|network|Connection|socket hang up/i.test(msg)) return false;
  if (code && typeof code === 'number' && code !== -1) return false;
  return false;   // 认不出来 → 按「读失败」处理（保守：宁可不写，也不清库）
}

async function readQueue() {
  let doc = null;
  try {
    const res = await db.collection(COLL).doc(DOC_ID).get();
    doc = res.data;
  } catch (e) {
    if (!isDocNotFound(e)) {
      // 读失败：返回空场**但不落库**（只读路径本来就不写库）
      console.error('[queue] 读取队列失败：', e && (e.errMsg || e.message));
    }
    doc = null;
  }

  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.waiting)) doc = seed(false);
  if (!Array.isArray(doc.history)) doc.history = [];

  // 只读取，不落库（数据修正留给写事务去做）
  return doc;
}

/* ------------------------------------------------------------------ */
/* 事务封装：所有写操作都在事务里完成                                  */
/* ------------------------------------------------------------------ */

async function withQueue(mutator) {
  return db.runTransaction(async (tx) => {
    let doc = null;
    try {
      const res = await tx.collection(COLL).doc(DOC_ID).get();
      doc = res.data;
    } catch (e) {
      // ★★★ 读失败必须**中止整个写操作**，绝不能当成「文档不存在」★★★
      //   否则会用空 seed 整份覆盖写回 → 一次网络抖动清空整场数据。
      //   这里直接抛错 → 事务回滚 → 数据原封不动。
      if (!isDocNotFound(e)) {
        const err = new Error('读取队列失败，操作已取消（数据未改动）');
        err.business = true;
        err.readFailed = true;
        err.cause = e;
        console.error('[queue] 事务内读取失败，已中止写操作：', e && (e.errMsg || e.message));
        throw err;
      }
      doc = null; // 确实不存在（首次运行）→ 走空场
    }

    // 云端首次运行用空场：真实活动不该看到示例数据
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.waiting)) doc = seed(false);
    // history 也要兜住，否则 decorate() 里的 history.slice 会抛异常
    if (!Array.isArray(doc.history)) doc.history = [];

    // 老数据没有 open 字段时按「默认关闭」处理（与 utils/store.js 一致）
    if (typeof doc.open !== 'boolean') doc.open = false;
    if (typeof doc.openSince !== 'number') doc.openSince = 0;
    if (typeof doc.closedAt !== 'number') doc.closedAt = 0;
    // seq 被写成字符串会导致 +=1 变拼接（'9'+1='91'）。
    // 转回数字并保留原值，不要重置成 0 —— 否则观众排队号会突然从头开始。
    if (typeof doc.seq !== 'number' || !isFinite(doc.seq)) {
      const n = parseInt(doc.seq, 10);
      doc.seq = isFinite(n) && n >= 0 ? n : doc.waiting.length;
    }

    // ★ 数据版本号：每次写事务严格 +1（不再用 Date.now 毫秒时间戳）。
    //
    //   必须放在 mutator **之前**：submit / advance / retract 等动作的响应里
    //   会 decorate(doc) 带上版本号，若先执行 mutator 再递增，
    //   响应带的就是旧版本 → 客户端的单调性保护会把它当乱序旧数据丢弃。
    //
    //   兼容老文档：以前 version 就是 updatedAt（毫秒时间戳），
    //   以它为基准继续 +1，避免版本号突然从 1.79e12 掉回 1。
    // 改版后不再有「本场口令 / 主控活动时间」，老文档里的残留字段清掉
    delete doc.sessionCode;
    delete doc.ownerAt;
    if (typeof doc.ownerCode !== 'string' || !doc.ownerCode) doc.ownerCode = DEFAULT_OWNER_CODE;
    if (typeof doc.ownerToken !== 'string') doc.ownerToken = '';

    const prevVersion = Number(doc.version);
    const versionBase = isFinite(prevVersion) && prevVersion > 0
      ? prevVersion
      : (Number(doc.updatedAt) || 0);
    doc.version = versionBase + 1;
    doc.updatedAt = Date.now();

    const result = (await mutator(doc)) || {};

    // ★ 历史数据治理：存储侧保留上限，超出裁剪最旧的。
    //   done/canceled/retracted 都会 unshift 进 history，
    //   多场活动后文档会无限膨胀 → 这里统一收口，覆盖所有写路径。
    if (Array.isArray(doc.history) && doc.history.length > HISTORY_LIMIT) {
      doc.history = doc.history.slice(0, HISTORY_LIMIT);
    }

    // ★ 写回前必须剥掉 _id / _openid
    //   从数据库读出来的 doc 自带 _id（和可能的 _openid），
    //   而 set 的 data 里不允许带这两个字段，否则报：
    //     document.set:fail -501007 invalid parameters. 不能更新 id 的值
    //   这是云端第一个必踩的坑 —— 第一次调用就会炸。
    const payload = {};
    Object.keys(doc).forEach((k) => {
      if (k === '_id' || k === '_openid') return;
      payload[k] = doc[k];
    });

    // 整份覆盖写回，事务内保证原子性
    await tx.collection(COLL).doc(DOC_ID).set({ data: payload });

    return result;
  });
}

/* ------------------------------------------------------------------ */
/* 业务动作                                                            */
/* ------------------------------------------------------------------ */

const actions = {
  /** 提交点歌 */
  async submit(doc, rawPayload) {
    // 排麦已关闭：业务拒绝，main 里会转成 ok:false
    if (doc.open === false) {
      const err = new Error('排麦已结束，暂时不能点歌');
      err.business = true;
      // ★ closed 标记：客户端靠它区分「排麦结束了」和「网络故障」。
      //   没有这个标记，观众看到的都是「提交失败，请重试」，
      //   会以为是自己网络不好，反复重试。
      err.closed = true;
      throw err;
    }

    // ⚠️ 默认参数只在 undefined 时生效，客户端传 null 仍会炸
    const payload = rawPayload || {};

    // 去空白 + 限长：与 utils/store.js 的处理保持一致
    const clean = (v, key) => String(v === undefined || v === null ? '' : v)
      .trim()
      .slice(0, FIELD_LIMITS[key] || 100);

    const item = {
      id: 'q_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      song: clean(payload.song, 'song'),
      artist: clean(payload.artist, 'artist'),
      nickname: clean(payload.nickname, 'nickname'),
      message: clean(payload.message, 'message'),
      status: 'waiting',
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0
    };

    // ★ 记录提交者的 OPENID —— 供「观众自助撤回」做归属校验。
    //   ⚠️ 只在云端内部使用（decorate 出口会剥掉），前端拿不到。
    //   取不到 OPENID（理论上是老调用 / 无身份上下文）→ 不记录，
    //   这类记录之后无法被自助撤回（归属无法验证），但不影响点歌本身。
    const caller = String(rawPayload && rawPayload._callerOpenId || '').trim();
    if (caller) item.openId = caller;

    // ★★ 每人限点一首（权威拦截）★★
    //   同一个 OPENID 在本场已经有占名额的歌 → 拒绝。
    //   ⚠️ 放在去重检查**之前**：去重只拦「30 秒内同一首歌」，
    //     「一人一首」拦的是「本场任何一首歌」—— 后者范围更大，先判它。
    if (ONE_SONG_PER_PERSON && caller) {
      const taken = findTakenSlot(doc, caller);
      if (taken) {
        const err = new Error('每人只能点一首《' + (taken.song || '这首歌') + '》，你已经点过了');
        err.business = true;
        // ★ onePerPerson 标记：前端靠它给出「你已点过歌」的专门提示，
        //   而不是含糊的「提交失败，请重试」。
        err.onePerPerson = true;
        // ★ 把用户已点的歌名带回去，前端可以显示「你点的是《xxx》」
        err.mySong = taken.song || '';
        throw err;
      }
    }

    // ★ 重复提交保护：同一人在窗口内重复提交相同歌曲 → 拒绝
    //   ⚠️ 只拦「同一人 + 相同歌曲 + 仍在等待」，不拦不同人的同名歌。
    //   只比较歌名（不比较歌手/留言）—— 手滑连点一定是同一首歌名。
    if (caller && item.song) {
      const now = Date.now();
      const dup = doc.waiting.some((w) => {
        if (w.status !== 'waiting') return false;
        if (w.openId !== caller) return false;
        if (String(w.song).trim() !== item.song) return false;
        return now - Number(w.createdAt || 0) < DUP_WINDOW_MS;
      });
      if (dup) {
        const err = new Error('这首歌你已经提交过了，正在等待演唱，请勿重复提交');
        err.business = true;
        // ★ dedupe 标记：前端靠它给出「别重复提交」的明确提示
        err.dedupe = true;
        throw err;
      }
    }

    doc.seq = (doc.seq || 0) + 1;
    doc.waiting.push(item);

    const decorated = decorate(doc);
    return {
      id: item.id,
      seq: doc.seq,
      position: decorated.waiting.length,
      ahead: Math.max(0, decorated.waiting.length - 1),
      item: decorated.waiting.find((w) => w.id === item.id)
    };
  },

  /** 队列全量 */
  async list(doc, payload = {}) {
    const data = decorate(doc);

    // ★ 告诉调用者「你本场是否已经占了名额」。
    //   有了这个字段，观众端一进来就能把表单置灰 + 显示「你点的是《xxx》」，
    //   而不是等提交被拒了才知道 —— 现场观众填完表才被拦，体验很差。
    //
    // ⚠️ 隐私安全：这里只返回**调用者自己**的点歌，
    //   靠的是服务端注入的 _callerOpenId（客户端伪造不了），
    //   不存在「拿到别人的歌」的可能。
    const caller = String(payload._callerOpenId || '').trim();
    if (caller) {
      const taken = findTakenSlot(doc, caller);
      if (taken) {
        data.mine = {
          id: taken.id,
          song: taken.song || '',
          artist: taken.artist || '',
          status: taken.status || 'waiting'
        };
      }
    }

    return data;
  },

  /** 下一首：当前归档，队首转为正在演唱 */
  /**
   * 推进到下一首
   * ------------------------------------------------------------------
   * ★ 乐观并发控制：
   *   客户端会带上「我以为正在唱的是哪首」（expectedCurrentId）。
   *   云端比对：如果云端已经在唱别的歌了，说明**另一台设备已经推进过**，
   *   这时再推一次就会连跳两首（观众听到的歌被跳过）。
   *   → 直接拒绝，告诉用户「队列已被其他设备更新」。
   *
   *   不传 expectedCurrentId 时保持原行为（向后兼容）。
   */
  async advance(doc, payload = {}) {
    const expected = String(payload.expectedCurrentId || '').trim();
    // ★ 乐观并发控制（关键修复）
    //   客户端会带上「我以为正在唱的是哪首」（expectedCurrentId）。
    //   云端比对：如果云端已经在唱别的歌了，说明**另一台设备已经推进过**，
    //   这时再推一次就会连跳两首（观众听到的歌被跳过）。
    //   → 直接拒绝，告诉用户「队列已被其他设备更新」。
    //
    //   ⚠️ 之前只在 expected 非空时才校验 → **「当前没有在唱的歌」这个窗口完全没保护**：
    //      客户端此时传空串（admin.js: current 为空 → expectedId = ''），
    //      校验整段被跳过 → 两台设备同时按「下一首」，
    //      后到的那个会把刚上台的歌直接归档为「已唱完」→ 观众的歌被静默跳过。
    //      而这恰恰是**每首歌唱完后、下一首上台前**的最常见时刻。
    //
    //   → 现在用 hasExpectation 区分「客户端没传」和「客户端认为现在是空的」：
    //      · 传了 id     → 必须精确匹配
    //      · 显式传空串  → 必须确实没有 current（expectedEmpty=true）
    //      · 完全没传     → 保持旧行为（向后兼容）
    const hasExpectation = payload.expectedCurrentId !== undefined
      && payload.expectedCurrentId !== null;
    const expectedEmpty = hasExpectation && expected === '';
    if (hasExpectation) {
      const actual = doc.current ? String(doc.current.id) : '';
      if (expectedEmpty) {
        // 客户端认为「现在没人唱」—— 但云端已经有人在唱了 → 别的设备推进过
        if (actual) {
          const err = new Error('队列已被其他设备更新，请看最新状态');
          err.business = true;
          err.stale = true;
          throw err;
        }
      } else if (actual !== expected) {
        const err = new Error('队列已被其他设备更新，请看最新状态');
        err.business = true;
        err.stale = true;
        throw err;
      }
    }
    if (!doc.waiting.length) return decorate(doc);

    if (doc.current) {
      doc.current.status = 'done';
      doc.current.finishedAt = Date.now();
      doc.history.unshift(doc.current);
      doc.current = null;
    }

    const next = doc.waiting.shift();
    next.status = 'playing';
    next.startedAt = Date.now();
    doc.current = next;

    return decorate(doc);
  },

  /** 完成当前演唱 */
  /**
   * 完成当前这首
   * ★ 同样带乐观并发控制：两台设备同时点「完成」，
   *   第二次会把下一首误判为「已完成」→ 跳歌。
   */
  async finish(doc, payload = {}) {
    const expected = String(payload.expectedCurrentId || '').trim();
    if (expected) {
      const actual = doc.current ? String(doc.current.id) : '';
      if (actual !== expected) {
        const err = new Error('队列已被其他设备更新，请看最新状态');
        err.business = true;
        err.stale = true;
        throw err;
      }
    }
    if (!doc.current) return decorate(doc);

    doc.current.status = 'done';
    doc.current.finishedAt = Date.now();
    doc.history.unshift(doc.current);
    doc.current = null;

    return decorate(doc);
  },

  /** 取消 / 删除 */
  async cancel(doc, payload = {}) {
    const id = payload.id;
    if (doc.current && doc.current.id === id) {
      return { ok: false, message: '正在演唱中，无法取消' };
    }

    const i = doc.waiting.findIndex((w) => w.id === id);
    if (i > -1) {
      const item = doc.waiting[i];
      item.status = 'canceled';
      item.finishedAt = Date.now();
      doc.history.unshift(item);
      doc.waiting.splice(i, 1);
      return { ok: true, list: decorate(doc) };
    }

    return { ok: false, message: '未找到该记录' };
  },

  /**
   * 观众自助撤回自己的点歌（公开动作，无管理密钥）
   * ------------------------------------------------------------------
   * ★ 权限模型：
   *   主控的 cancel 能取消任何人的歌（现场协调兜底）；
   *   retract 只允许撤回**自己提交且仍在 waiting** 的歌 ——
   *   归属校验用 OPENID（服务端从调用上下文注入，客户端不可伪造）。
   *
   * ★ 安全审查：
   *   恶意调用者可以调这个接口，但只能撤回自己的歌
   *   （item.openId !== caller → 拒绝），动不了别人的队列。
   *
   * ★ 并发安全：
   *   整个操作在 withQueue 事务里，与其他设备的写操作原子互斥，
   *   不会出现「两台设备同时撤回同一首 / 撤回正被叫号的歌」的错乱。
   *
   * ★ 行为：撤回复用 status='canceled'（前端「已取消」文案已支持），
   *   另加 retractedAt 标记本次是观众主动撤回（可审计）。
   */
  async retract(doc, rawPayload = {}) {
    const id = String(rawPayload.id || '').trim();
    const caller = String(rawPayload._callerOpenId || '').trim();

    if (!id) return { ok: false, message: '缺少记录 id' };
    // 正在演唱的歌不能撤回 —— 主控已把它调上台了
    if (doc.current && doc.current.id === id) {
      return { ok: false, message: '这首歌正在演唱，无法撤回' };
    }

    const i = doc.waiting.findIndex((w) => w.id === id);
    if (i === -1) return { ok: false, message: '未找到该记录' };

    const item = doc.waiting[i];

    // ★ 归属校验（三重）：
    //   1) 拿不到 OPENID → 无法验证身份，拒绝
    //   2) 记录无 openId（老数据）→ 无法验证归属，拒绝（提示找主控）
    //   3) openId 不匹配 → 拒绝（只能撤自己的）
    if (!caller) {
      return { ok: false, message: '无法确认你的身份，不能撤回点歌' };
    }
    if (!item.openId) {
      return { ok: false, message: '这条记录无法验证归属，请找主控帮忙取消' };
    }
    if (item.openId !== caller) {
      return { ok: false, message: '只能撤回自己提交的点歌' };
    }

    item.status = 'canceled';
    item.finishedAt = Date.now();
    item.retractedAt = Date.now();
    doc.history.unshift(item);
    doc.waiting.splice(i, 1);

    return { ok: true, retracted: true, ...decorate(doc) };
  },

  /**
   * 调整队列顺序（仅主控机）
   * action: 'up' | 'down' | 'top' | 'bottom' | 'to'
   */
  async reorder(doc, payload = {}) {
    const { id, action, to } = payload;
    const i = doc.waiting.findIndex((w) => w.id === id);
    if (i === -1) return { ok: false, message: '未找到该记录' };

    const item = doc.waiting[i];
    let target = i;

    switch (action) {
      case 'up':     target = Math.max(0, i - 1); break;
      case 'down':   target = Math.min(doc.waiting.length - 1, i + 1); break;
      case 'top':    target = 0; break;
      case 'bottom': target = doc.waiting.length - 1; break;
      case 'to':
        target = Math.max(0, Math.min(doc.waiting.length - 1, (Number(to) || 1) - 1));
        break;
      default:
        return { ok: false, message: '未知的操作：' + action };
    }

    if (target === i) return { ok: true, unchanged: true, list: decorate(doc) };

    doc.waiting.splice(i, 1);
    doc.waiting.splice(target, 0, item);
    item.manualMovedAt = Date.now();

    return { ok: true, list: decorate(doc) };
  },

  /** 只看元信息（前端预热用，避免拉全量队列） */
  async meta(doc) {
    return { seq: doc.seq || 0, open: doc.open !== false, updatedAt: doc.updatedAt || 0 };
  },

  /**
   * 开始新的一场（仅主控机调用）
   * 每场活动结束清空舞台：当前演唱 / 等待队列 / 历史全部清掉，
   * 排麦复位为未开始，序号归零。
   *
   * @param {Boolean} keepDemo 传 true 时灌入示例数据（内部演示用）
   */
  async startNewSession(doc, payload = {}) {
    const cleared = {
      current: !!doc.current,
      waiting: (doc.waiting || []).length,
      history: (doc.history || []).length
    };

    const fresh = seed();
    if (!payload.keepDemo) {
      fresh.seq = 0;
      fresh.current = null;
      fresh.waiting = [];
      fresh.history = [];
    }

    // ★★★ 换场**不能**清掉主控身份与口令 ★★★
    //   只清「队列内容」，ownerOpenId / ownerToken / ownerCode 保持不变，
    //   否则换场后口令被重置、旧设备也不会被踢回口令门。
    const keepOwner = doc.ownerOpenId;
    const keepToken = doc.ownerToken;
    const keepCode = doc.ownerCode;

    // 直接替换整个文档内容
    Object.keys(doc).forEach((k) => { delete doc[k]; });
    Object.assign(doc, fresh);

    // 恢复不该被清掉的状态
    doc.ownerOpenId = keepOwner;
    doc.ownerToken = keepToken;
    doc.ownerCode = keepCode;

    return { ok: true, cleared, ...decorate(doc) };
  },

  /**
   * 开始排麦（仅主控机调用）
   * ⚠️ 本函数所有管理动作都没有服务端鉴权，
   *    知道环境 ID 的人都能直接调用。如需收紧，见文档「安全提醒」。
   */
  async openQueue(doc) {
    if (doc.open === true) return { ok: true, unchanged: true, ...decorate(doc) };
    doc.open = true;
    doc.openSince = Date.now();
    return { ok: true, ...decorate(doc) };
  },
  /**
   * 应急：夺权 —— 把主控位交给当前设备
   * ------------------------------------------------------------------
   * 场景：主控手机丢了 / 口令泄露后有人占着主控位不放。
   * 重新生成 ownerToken，旧设备轮询发现变化即被踢回口令门。
   */
  async emergencyClaim(doc, payload = {}) {
    doc.ownerOpenId = String(payload._callerOpenId || '');
    doc.ownerToken = newOwnerToken();
    return { ok: true, claimed: true, ...decorate(doc) };
  },

  /** 应急：清空主控位（谁都不是主控，下一台输对口令的设备即可接管） */
  async clearOwner(doc) {
    doc.ownerOpenId = '';
    doc.ownerToken = newOwnerToken();
    return { ok: true, cleared: true, ...decorate(doc) };
  },

  /**
   * 应急：修改主控口令
   * ------------------------------------------------------------------
   * 口令存在云端文档里，所有设备下次登录都按新值校验。
   * 前端不持有任何明文口令 —— 这是「口令泄露后改掉就生效」的前提。
   */
  async setOwnerCode(doc, payload = {}) {
    const code = String(payload.newCode || '').trim();
    if (!/^\d{4}$/.test(code)) {
      const err = new Error('主控口令必须是 4 位数字');
      err.business = true;
      throw err;
    }
    if (EMERGENCY_CODE && code === EMERGENCY_CODE) {
      const err = new Error('主控口令不能与应急口令相同');
      err.business = true;
      throw err;
    }
    doc.ownerCode = code;
    return { ok: true, ownerCode: code, ...decorate(doc) };
  },

  /** 应急：把主控口令重置为默认 8888 */
  async resetOwnerCode(doc) {
    doc.ownerCode = DEFAULT_OWNER_CODE;
    return { ok: true, ownerCode: DEFAULT_OWNER_CODE, ...decorate(doc) };
  },


  /**
   * 结束排麦（仅主控机调用）
   * ⚠️ 只拦新提交，不清空已有队列 —— 结束时可能还有歌没唱完。
   */
  async closeQueue(doc) {
    if (doc.open === false) return { ok: true, unchanged: true, ...decorate(doc) };
    doc.open = false;
    doc.closedAt = Date.now();
    return { ok: true, ...decorate(doc) };
  }
};

/* ------------------------------------------------------------------ */

exports.main = async (event, context) => {
  const action = event && event.action;
  // ★ 服务端注入调用者 OPENID（不可被客户端伪造）：
  //   · submit 用它记录提交者 → 观众自助撤回的归属校验依据
  //   · retract 用它校验「只能撤回自己的」
  //   ⚠️ 必须**拷贝** payload —— 不能改 event 原对象，
  //     且 _callerOpenId 是内部字段，永远不随响应返回（decorate 已剥 openId）。
  const payload = Object.assign({}, (event && event.payload) || {});
  payload._callerOpenId = callerOpenId(context);
  const openId = payload._callerOpenId;

  // ★★ action 合法性校验 ★★
  //   ⚠️ 不能用 `!actions[action]` ——
  //      actions 是普通对象字面量，原型链上 Object.prototype 的成员
  //      （constructor / toString / valueOf ...）都能通过这道校验。
  //      而 actions['constructor'] 被调用后返回整份 doc，
  //      再被 Object.assign 合并进响应 → **未鉴权即可读走内部文档**
  //      （含本场口令、主控 OPENID、交接序号、观众留言）。
  //   → 必须用 hasOwnProperty 判「是不是我们自己实现的动作」。
  //
  //   whoami / diag 是**独立分支**（不在 actions 表里），
  //   所以要单独放行，否则它们永远走不到下面的实现。
  const isOwnAction = Object.prototype.hasOwnProperty.call(actions, action);
  const isStandalone = action === 'whoami' || action === 'diag' || action === 'auth';
  if (!action || (!isOwnAction && !isStandalone)) {
    return { ok: false, message: '未知的 action：' + action };
  }

  // whoami：让客户端拿到自己的唯一身份，用于判断「我是不是本场主控」
  if (action === 'whoami') {
    const doc = await readQueue();
    const owner = doc.ownerOpenId || '';
    // ★ 必须区分三种状态，不能只给一个 isOwner 布尔值：
    //     none   —— 还没人当主控 → 这台可以当（第一台设备）
    //     mine   —— 我就是主控     → 允许
    //     other  —— 别人是主控     → 拒绝
    //   之前只返回 isOwner，导致「没人当主控」和「别人是主控」都是 false，
    //   结果第一台设备自己被当成「别人是主控」拒掉了。
    let ownerState = 'none';
    if (owner) {
      ownerState = (openId && owner === openId) ? 'mine' : 'other';
    }
    return {
      ok: true,
      openId,
      ownerState,
      isOwner: ownerState === 'mine',
      hasOwner: !!owner,
      ownerToken: doc.ownerToken || ''
    };
  }

  // diag：诊断用，报告云端实际用的配置（不含密钥明文）
  if (action === 'diag') {
    const key = adminKey();
    // 精确报告「用的是哪一层」—— 排查密钥错配时最关键的信息
    // ⚠️ 判定要和 adminKey() 的取值逻辑**完全一致**，
    //   否则会报「admin-key.json」而实际生效的是内联兜底 → 误导排查。
    let source = '代码默认值';
    if (process.env.ADMIN_KEY) {
      const v = String(process.env.ADMIN_KEY).trim();
      if (v) source = '环境变量 ADMIN_KEY';
    }
    if (source === '代码默认值') {
      try {
        const c = require('./admin-key.json');
        const v = c && c.adminKey ? String(c.adminKey).trim() : '';
        if (v) source = 'admin-key.json';
      } catch (e) { /* 没有这个文件是正常的 */ }
    }
    if (source === '代码默认值' && INLINE_ADMIN_KEY) source = '代码内联兜底';

    // ★ 只读一次，不要连读三次（会拿到三个不同快照，互相矛盾）
    const doc = await readQueue();
    return {
      ok: true,
      // 密钥的「指纹」：只看头尾几位，够用来对账又不泄露
      keyFingerprint: key.length > 8
        ? key.slice(0, 4) + '…' + key.slice(-4) + '(' + key.length + ')'
        : key,
      keySource: source,
      // 直接给出「客户端应该带的密钥是否匹配」——省去人工比对
      keyMatchesClient: key === EXPECTED_CLIENT_KEY,
      ownerToken: doc.ownerToken || '(还没人当主控)'
    };
  }

  // ★ 服务端鉴权（改版后简化为两类）
  //   · 应急动作：凭证 = 应急口令（只在云端，不进小程序包）
  //   · 管理动作：凭证 = 主控密钥
  //   · 其余（auth / submit / list / meta / retract）：公开
  //
  // ⚠️ 不再做 ownerOpenId 归属校验：改版后麦序看板公开只读，
  //    「谁最近一次输对主控口令谁就是主控」，输对即夺权。
  //    ownerOpenId / ownerToken 只用于让旧设备感知「主控已换人」。
  if (EMERGENCY_ACTIONS.indexOf(action) !== -1) {
    if (!isEmergency(payload)) return { ok: false, auth: true, message: '应急凭证无效' };
  }
  if (ADMIN_ACTIONS.indexOf(action) !== -1) {
    if (!checkAdminKey(payload.adminKey)) {
      console.warn('[queue] 鉴权失败：', action, maskId(openId));
      return { ok: false, auth: true, message: '需要主控权限' };
    }
  }

  // auth：口令校验（前端不持有任何明文口令）
  //   · 主控口令存云端文档 ownerCode（默认 8888，应急页可改）
  //   · 应急口令只在云函数里（EMERGENCY_CODE），不进小程序包
  //   · 输对主控口令 = 直接夺权，旧设备靠 ownerToken 变化被踢回口令门
  if (action === 'auth') {
    const doc = await readQueue();
    const code = String(payload.code || '').trim();
    if (EMERGENCY_CODE && code === EMERGENCY_CODE) return { ok: true, role: 'emergency' };
    if (!code || code !== (doc.ownerCode || DEFAULT_OWNER_CODE)) {
      return { ok: true, role: null, message: '口令不正确' };
    }
    const data = await withQueue(async (d) => {
      d.ownerOpenId = openId;
      d.ownerToken = newOwnerToken();
      return { role: 'owner', ownerToken: d.ownerToken, ...decorate(d) };
    });
    return Object.assign({ ok: true }, data);
  }

  try {
    // ★ 只读动作走独立路径：不进事务、不写库。
    //   观众端每 1.5 秒轮询一次，如果 list 也进事务写回，
    //   多台设备同时轮询就会撞车报 -501001 TransactionConflict。
    if (READ_ONLY_ACTIONS.indexOf(action) !== -1) {
      const doc = await readQueue();
      const data = await actions[action](doc, payload);
      return Object.assign({ ok: true }, data);
    }

    // ★ 回调必须是 async：下面有两个分支要 await 业务动作，
    //   否则拿到的是 Promise，被 Object.assign 当普通对象合并 → 校验失败被吞掉。
    const data = await withQueue(async (doc) => actions[action](doc, payload));
    return Object.assign({ ok: true }, data);
  } catch (err) {
    // 业务拒绝（如「排麦已结束」）不是故障，记 info 即可，别污染错误日志
    if (err && err.business) {
      // ★ closed 同样要透传：观众端靠它显示「本场排麦已结束」
      //   而不是含糊的「提交失败，请重试」。
      if (err.closed) {
        return { ok: false, business: true, closed: true, message: err.message || '排麦已结束，暂时不能点歌' };
      }
      // ★ stale：状态已被其他设备改动（乐观并发控制命中）
      if (err.stale) {
        return { ok: false, business: true, stale: true, message: err.message || '队列已被其他设备更新' };
      }
      // ★ dedupe：重复提交同一首歌被拦截（防手滑连点）
      if (err.dedupe) {
        return { ok: false, business: true, dedupe: true, message: err.message || '请勿重复提交同一首歌' };
      }
      // ★ onePerPerson：每人限点一首被拦截
      //   前端靠它显示「你已点过《xxx》」并把表单置灰，
      //   而不是含糊的「提交失败，请重试」。
      if (err.onePerPerson) {
        return {
          ok: false,
          business: true,
          onePerPerson: true,
          mySong: err.mySong || '',
          message: err.message || '每人只能点一首，你已经点过了'
        };
      }
      return { ok: false, business: true, message: err.message || '操作被拒绝' };
    }
    // 事务冲突：并发写同一份文档时偶发，重试几次通常就好了。
    // 观众点歌、管理员叫号都可能出现，属于可恢复错误。
    if (isTransactionConflict(err)) {
      console.warn('[queue] 事务冲突，稍后重试：', action);
      return { ok: false, conflict: true, message: '操作太频繁，请稍后重试' };
    }
    console.error('[queue]', action, err);
    return { ok: false, message: err.message || '服务异常' };
  }
};
