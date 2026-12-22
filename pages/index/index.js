const app = getApp();
const api = require('../../utils/api');
const config = require('../../config/index');
const youpuyue = require('../../utils/youpuyue');

/**
 * 麦序折叠阈值：默认只展示前 4 组，其余折叠
 * ★ 现场观众只想知道「还有几组、我排第几」，
 *   十几条全摊开会把「正在唱」挤出视野，反而更费事。
 *   想看全部的可以点「展开全部 N 组」（纯本地切换，不发请求）。
 */
const BOARD_FOLD_LIMIT = 4;

/**
 * 拼「歌手 · 昵称」这一行演唱信息
 * ★ 「正在唱」卡和队列行必须用同一个格式 ——
 *   队列行原来只显示昵称，光一个「2」根本看不出是谁在唱。
 * ★ 歌手或昵称为空时不留多余的分隔点（避免出现「· 2」这种断头句）。
 */
function metaText(artist, nickname) {
  const a = String(artist || '').trim();
  const n = String(nickname || '').trim();
  if (a && n) return a + ' · ' + n;
  return a || n || '';
}

Page({
  data: {
    band: config.band,
    /** 各字段长度上限，与后端 config.fieldLimits 保持一致 */
    limits: config.fieldLimits,
    /** 实时排队概览 */
    stats: { ahead: 0, etaMinutes: 0, playing: null },
    /** 全场麦序（公开只读）
     *  · board        —— 当前渲染的条目（默认前 4 组，展开后是全部）
     *  · boardAll     —— 全量条目（list 本来就返回 waiting，展开零请求）
     *  · current      —— 当前正在演唱（公开只读）
     * 不显示留言：观众要的是「到我没」，不是别人写的自由文本。 */
    board: [],
    boardAll: [],
    boardExpanded: false,
    boardTotal: 0,
    current: null,
    /**
     * ★ 本机本场已点的那首歌（来自 list 的 mine 字段）
     * 非空 = 已经点过了 → 表单置灰、按钮变「你已点过歌」。
     * ⚠️ 云端与本地模式都返回这个字段，页面不用区分数据来源。
     */
    mine: null,
    /** 排麦是否开放：默认关闭，等主控机开始排麦 */
    open: false,
    /** 本场是否曾经开始过：false = 还没开始（区别于「已开始过又结束」） */
    started: false,
    /** 表单 */
    form: { song: '', artist: '', nickname: '', message: '' },
    /** 校验错误：字段名 -> 文案 */
    errors: {},
    submitting: false,

    /**
     * 诊断信息（排查多设备不同步用）
     * cloudOk: 是否成功连上云端。false 说明数据存在本机，多设备不会同步。
     */
    cloudOk: true,
    cloudErr: '',
    driverName: '',
    /** 诊断条是否展开详细错误 */
    showDiag: false
  },

  onLoad() {
    this.setData({ band: config.band, driverName: this.driverLabel() });
  },

  onShow() {
    this.refreshStats();
    // 实时同步：轮询 + 订阅
    this.stopPoll = api.startPolling(() => this.applyStats());
    this.unsubscribe = api.subscribe(() => this.applyStats());
    // 订阅降级事件：云端挂了要明确告诉用户「多设备不同步」
    this.unwatchDegraded = api.onDegraded((info) => {
      this.setData({
        cloudOk: false,
        cloudErr: info.message,
        driverName: this.driverLabel(),
        showDiag: true
      });
    });
  },

  onHide() {
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
    if (this.unwatchDegraded) this.unwatchDegraded();
  },

  onUnload() {
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
    if (this.unwatchDegraded) this.unwatchDegraded();
  },

  /* ---------------------------------------------------------------- */

  applyStats() {
    api.list().then((raw) => {
      // ⚠️ 云端与本地返回的形状不同：
      //   云端 → 扁平 { ok, open, current, waiting, ... }
      //   本地 → utils/store.js 的 decorate() 也是扁平的，
      //          但 admin.js 那边遇到过嵌套形状（{ ok, data: {...} }），
      //          这里同样兜住两种形状，避免某天再翻一次这个坑。
      const data = (raw && raw.data && typeof raw.data === 'object' && Array.isArray(raw.data.waiting))
        ? raw.data
        : raw;

      const total = data.waiting.length;
      // ★ 全量条目一次算好存住 —— 「展开全部」只是换渲染数组，不发任何请求
      // ★ 必须带 artist：谱子链接靠「歌名 + 歌手」才能精确命中，
      //   少了歌手就只能模糊搜索，现场翻谱会很慢。
      // ★ meta = 「歌手 · 昵称」：
      //   队列行原来只显示昵称，光看「2」根本不知道是谁在唱；
      //   而「正在唱」卡显示的是「歌手 · 昵称」——
      //   两处格式必须一致，所以统一在这里拼好，WXML 直接渲染。
      const boardAll = data.waiting.map((x, i) => ({
        id: x.id,
        position: i + 1,
        song: x.song,
        artist: x.artist,
        nickname: x.nickname,
        meta: metaText(x.artist, x.nickname)
      }));
      const expanded = this.data.boardExpanded;
      this.setData({
        open: data.open !== false,
        // closedAt > 0 表示「开过门又关上了」→ 文案用「已结束」
        // 否则是「从未开过门」→ 文案用「还没开始」
        started: !!(data.closedAt > 0),
        stats: {
          ahead: total,
          etaMinutes: total * config.band.avgSongMinutes,
          playing: data.current ? { song: data.current.song, artist: data.current.artist } : null
        },
        // ★ 不需要额外请求：list 本来就返回 waiting，轮询频率也不用改
        boardTotal: total,
        boardAll: boardAll,
        board: expanded ? boardAll : boardAll.slice(0, BOARD_FOLD_LIMIT),
        // 当前正在演唱（公开只读）
        current: data.current ? {
          song: data.current.song,
          artist: data.current.artist,
          nickname: data.current.nickname,
          meta: metaText(data.current.artist, data.current.nickname)
        } : null,
        // ★ 本机已点的那首歌（没有就是 null）
        //   ⚠️ 云端 list 只在调用者已占名额时才带 mine 字段；
        //     本地 decorate 同理（taken 为 null 时字段值为 undefined）。
        mine: data.mine ? {
          id: data.mine.id,
          song: data.mine.song || '',
          artist: data.mine.artist || '',
          // status: waiting 排队中 / playing 正在唱 / done 已唱完
          status: data.mine.status || 'waiting'
        } : null
      });
      // 连上了 → 清掉错误提示
      if (!this.data.cloudOk) {
        this.setData({ cloudOk: true, cloudErr: '', driverName: this.driverLabel() });
      }
    }).catch((err) => {
      // 云端调用失败：明确告诉用户「现在数据存在本机，多设备不同步」
      this.setData({
        cloudOk: false,
        cloudErr: (err && err.message) || '连接失败',
        driverName: this.driverLabel()
      });
    });
  },

  /**
   * 当前数据来源的中文名
   * local = 数据只在本机（多设备不同步）
   * cloud = 云端（多设备同步）
   * http  = 自建后端
   */
  driverLabel() {
    const d = api.driver;
    if (d === 'cloud') return '云端';
    if (d === 'http') return '自建后端';
    return '本机（不跨设备）';
  },

  /** 点诊断条展开/收起详细错误 */
  onToggleDiag() {
    this.setData({ showDiag: !this.data.showDiag });
  },

  refreshStats() { this.applyStats(); },

  /* ---------------------------------------------------------------- */

  onInput(e) {
    const field = e.currentTarget.dataset.field;
    const value = e.detail.value;
    this.setData({ ['form.' + field]: value });
    if (this.data.errors[field]) {
      this.setData({ ['errors.' + field]: '' });
    }
  },

  onBlur(e) {
    const field = e.currentTarget.dataset.field;
    const label = { song: '歌曲名称', artist: '原唱', nickname: '演唱者' }[field];
    if (label && !String(e.detail.value).trim()) {
      this.setData({ ['errors.' + field]: '请填写' + label });
    }
  },

  /** 校验 */
  validate() {
    const v = this.data.form;
    const errors = {};
    if (!v.song.trim()) errors.song = '请填写歌曲名称';
    if (!v.artist.trim()) errors.artist = '请填写原唱';
    if (!v.nickname.trim()) errors.nickname = '请填写演唱者';
    if (v.message.length > this.data.limits.message) {
      errors.message = '留言最多 ' + this.data.limits.message + ' 字';
    }
    this.setData({ errors });
    return !Object.keys(errors).length;
  },

  onSubmit() {
    if (this.data.submitting) return;

    // 本机状态已知关闭时，先拦一道，别让观众白填一遍
    if (!this.data.open) {
      this.onQueueClosed();
      return;
    }

    // ★ 每人限点一首 —— 本机已经点过了，直接拦在提交之前。
    //   ⚠️ 这一层只是「体验优化」，权威判定在云端（utils/api.js → 云函数）。
    //     前端拦下来，观众不用白填一遍表、才被告知「你已经点过了」。
    if (this.data.mine) {
      this.onAlreadySubmitted();
      return;
    }

    if (!this.validate()) {
      wx.showToast({ title: '请完善必填项', icon: 'none' });
      return;
    }

    const v = this.data.form;
    this.setData({ submitting: true });

    api.submit({
      song: v.song.trim(),
      artist: v.artist.trim(),
      nickname: v.nickname.trim(),
      message: v.message.trim()
    }).then((res) => {
      app.addMine(res.id);
      this.setData({ submitting: false });
      wx.redirectTo({ url: '/pages/success/success?id=' + res.id });
    }).catch((err) => {
      this.setData({ submitting: false });
      // 提交瞬间乐队刚好结束了排麦
      if (err && err.closed) {
        this.setData({ open: false });
        this.onQueueClosed();
        return;
      }
      // ★ 重复提交保护命中：云端拦截了同一首歌的快速重复提交
      if (err && err.dedupe) {
        wx.showModal({
          title: '这首歌已在排队',
          content: (err && err.message) || '这首歌你已经提交过了，正在等待演唱。',
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#1E1E21'
        });
        return;
      }
      // ★ 每人限点一首被云端拦截
      //   ⚠️ 走到这里说明本机的 mine 状态与云端不一致
      //     （比如刚清过缓存、或换了设备）—— 立刻刷新一次把状态拉回来。
      if (err && err.onePerPerson) {
        this.applyStats();
        this.onAlreadySubmitted(err.mySong);
        return;
      }
      wx.showToast({ title: '提交失败，请重试', icon: 'none' });
    });
  },

  /**
   * 「每人限点一首」的统一提示
   * ------------------------------------------------------------------
   * @param {String} song 观众已经点的那首歌（可空）
   */
  onAlreadySubmitted(song) {
    const name = String(song || (this.data.mine && this.data.mine.song) || '').trim();
    wx.showModal({
      title: '你已经点过歌了',
      content: (name ? '《' + name + '》' : '你点的歌')
        + '已经在排队。\n\n本场每人限点一首，请在「我的」里查看排队进度。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#1E1E21'
    });
  },

  /** 排麦关闭的统一提示（区分「还没开始」和「已结束」） */
  onQueueClosed() {
    const started = this.data.started;
    wx.showModal({
      title: started ? '排麦已结束' : '排麦还没开始',
      content: started
        ? '乐队已经结束本场点歌，暂时不能再提交了。\n\n你已排队的歌不受影响，还是会正常唱。'
        : '乐队还没开始收单，请稍等片刻，看到「提交点歌」变亮再填。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#1E1E21'
    });
  },

  /** 展开 / 收起完整麦序 —— 纯渲染切换，不发任何请求 */
  onToggleBoard() {
    const expanded = !this.data.boardExpanded;
    this.setData({
      boardExpanded: expanded,
      board: expanded ? this.data.boardAll : this.data.boardAll.slice(0, BOARD_FOLD_LIMIT)
    });
  },

  /* ---------------------------------------------------------------- */
  /* 谱子入口（从工作台搬到点歌页）                                    */
  /* ---------------------------------------------------------------- */

  /**
   * 查看队列里某一首的谱子
   * ★ dataset 传整个 item（含 song + artist），拼出的链接能精确命中。
   */
  onOpenScore(e) {
    const item = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.item;
    if (item) youpuyue.open(item);
  },

  /** 查看当前正在演唱这首歌的谱子 */
  onOpenCurrentScore() {
    if (this.data.current) youpuyue.open(this.data.current);
  },

  /** 进入工作人员工作台（看板页要输主控口令才能操作） */
  goAdmin() {
    // 加 fail 回调：navigateTo 失败时默认是静默的，
    // 页面栈已满 10 层或路径写错都看不到任何提示
    wx.navigateTo({
      url: '/pages/admin/admin',
      fail: (err) => {
        console.error('[index] 进入看板失败', err);
        // 栈满时降级为重定向
        wx.redirectTo({ url: '/pages/admin/admin' });
      }
    });
  },

  goMyQueue() {
    wx.navigateTo({ url: '/pages/my-queue/my-queue' });
  },

  shareAppMessage() {
    return {
      title: config.band.name + ' · ' + config.band.subtitle,
      path: '/pages/index/index'
    };
  }
});