const app = getApp();
const api = require('../../utils/api');
const config = require('../../config/index');
const fmt = require('../../utils/format');
const auth = require('../../utils/auth');

/**
 * 管理端（改版）
 * ------------------------------------------------------------------
 * ★ 非主控只能看到口令门禁，输对主控口令才进工作台：
 *   公开信息（正在唱 / 全场麦序）已经全部搬到观众端首页。
 *   输对主控口令 = 直接成为主控（云端夺权）。
 *   旧设备轮询发现 ownerToken 变了 → 清本机主控标记、踢回只读并提示。
 *
 * ★ 口令全在云端：前端不持有任何口令明文。
 * ★ 出口用微信原生导航栏的返回箭头，页面内不再重复放「返回点歌」。
 */
Page({
  data: {
    /** 是否解锁了主控操作权限 */
    isOwner: false,
    /** 队列条目是否显示留言（公开视图只显示序号/歌名/昵称，主控看全量） */
    showMessages: false,
    passcode: '',
    authErr: '',
    codeLength: auth.length,
    /** 被另一台设备夺权时的一次性提示 */
    ownerTaken: false,

    orderId: '',
    jumpValue: '',

    open: false,
    started: false,

    current: null,
    waiting: [],
    history: [],

    elapsed: '00:00',
    liveTimer: null,

    showHistory: false,
    lastSync: '',
    busy: false,
    loading: true
  },

  onLoad() {
    app.restoreLocal();
    this._version = 0;
    this._ownerToken = auth.ownerToken();
    this.setData({ isOwner: auth.isOwner(), showMessages: auth.isOwner() });
  },

  onShow() {
    this.refresh();
    this.start();
    if (!this.unwatchDegraded) {
      this.unwatchDegraded = api.onDegraded(() => {
        wx.showModal({
          title: '云端连接中断',
          content: '当前显示的是本机缓存的数据，多台设备之间不会同步。\n\n'
            + '请检查网络，系统会自动重试连接。',
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#C7401F'
        });
      });
    }
    if (!this.unwatchRecovered) {
      this.unwatchRecovered = api.onRecovered(() => {
        wx.showToast({ title: '云端已重新连接', icon: 'success', duration: 1800 });
        this.refresh();
      });
    }
  },

  onHide() {
    this.stopLiveTimer();
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
  },

  onUnload() {
    this.stopLiveTimer();
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
    if (this.unwatchDegraded) this.unwatchDegraded();
    if (this.unwatchRecovered) this.unwatchRecovered();
  },

  start() {
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
    this.stopPoll = api.startPolling((data) => this.apply(data), config.adminPollInterval);
    this.unsubscribe = api.subscribe((data) => this.apply(data));
    this.startLiveTimer();
  },

  /* ================================================================ */
  /* 解锁 / 退出                                                        */
  /* ================================================================ */

  onPasscodeInput(e) {
    const digits = String(e.detail.value).replace(/\D/g, '').slice(0, this.data.codeLength);
    this.setData({ passcode: digits, authErr: '' });
  },

  /**
   * 提交口令 —— 全由云端裁决
   *   role=owner     → 成为主控（云端已夺权），记下 ownerToken
   *   role=emergency → 跳应急页，凭证只存内存
   *   role=null      → 输错，提示即可
   *
   * ★ 不再做「输错 N 次锁死本机」：
   *   原来锁 20 次是为了防观众乱试，但代价是现场设备一旦被锁死，
   *   就得靠「清本机缓存」自救（还得在页面上摆个入口，很难看）。
   *   → 取消限制：输错就提示，想继续输继续输。
   *   口令本身的安全性由云端校验负责，前端计数只是心理安慰。
   */
  onUnlock() {
    const code = String(this.data.passcode || '').trim();
    if (!code) { this.setData({ authErr: '请输入口令' }); return; }
    this.setData({ busy: true });
    api.verifyCode(code).then((r) => {
      this.setData({ busy: false });
      if (r && r.role === 'emergency') {
        auth.setEmergencyKey(code);
        this.setData({ passcode: '', authErr: '' });
        wx.navigateTo({ url: '/pages/emergency/emergency' });
        return;
      }
      if (r && r.role === 'owner') {
        auth.confirmOwner(r.ownerToken || '');
        this._ownerToken = r.ownerToken || '';
        this.setData({
          isOwner: true, showMessages: true, ownerTaken: false,
          passcode: '', authErr: ''
        });
        wx.showToast({ title: '你已成为本场主控', icon: 'success', duration: 1500 });
        this.refresh();
        return;
      }
      this.setData({ passcode: '', authErr: '口令不正确' });
    }).catch((err) => {
      this.setData({ busy: false, authErr: (err && err.message) || '无法连接云端，请检查网络' });
    });
  },

  /** 退出主控身份：只清本机，不动云端主控位 */
  onLock() {
    auth.revoke();
    this.setData({ isOwner: false, showMessages: false, ownerTaken: false });
    wx.showToast({ title: '已退出主控', icon: 'none' });
  },

  /** 业务操作前的本机权限守卫 */
  requireOwner(actionName) {
    if (this.data.isOwner) return true;
    wx.showModal({
      title: '需要主控权限',
      content: '「' + actionName + '」需要在这台设备上解锁主控。\n\n'
        + '看麦序、查歌谱不受影响。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#1E1E21'
    });
    return false;
  },

  showActionError(err, fallback) {
    if (err && err.stale) {
      wx.showModal({
        title: '队列已被其他设备更新',
        content: '另一台设备刚刚也操作了队列。已为你刷新到最新状态，请确认后再操作。',
        showCancel: false, confirmText: '知道了', confirmColor: '#1E1E21'
      });
      this.refresh();
      return;
    }
    if (err && err.auth) {
      wx.showModal({
        title: '需要主控权限',
        content: '云端拒绝了这次操作。多半是云函数和管理密钥没配好，请检查云函数是否已重新部署。',
        showCancel: false, confirmText: '知道了', confirmColor: '#1E1E21'
      });
      return;
    }
    if (err && err.conflict) {
      wx.showToast({ title: '操作太频繁，请重试', icon: 'none' });
      return;
    }
    wx.showToast({ title: (err && err.message) || fallback || '操作失败', icon: 'none' });
  },

  /* ================================================================ */
  /* 队列数据                                                          */
  /* ================================================================ */
  refresh() {
    api.list().then((data) => this.apply(data));
  },

  /**
   * 归一化「队列数据」的形状
   * ------------------------------------------------------------------
   * ⚠️ 云端和本地的返回结构不一样：
   *   云端（cloudfunctions/queue）→ 扁平：{ ok, open, current, waiting, history, version }
   *   本地（utils/store.js）        → 嵌套：{ ok, data: { open, current, waiting, ... } }
   *
   *   之前三个地方硬写 `this.apply(r.data)`，
   *   云端模式下 r.data 是 undefined → apply() 第一行就抛 TypeError，
   *   表现是「开始排麦/结束排麦/开始新的一场」全部报 JS 错误，
   *   而云端其实早就写成功了 —— 用户以为失败再点一次，更糟。
   *
   * → 统一在这里归一，两种形状都能正确处理。
   */
  applyQueueData(r) {
    if (!r) return;
    // 嵌套形状（本地）：取 .data
    // 扁平形状（云端）：r 本身就是队列数据
    const data = (r.data && typeof r.data === 'object') ? r.data : r;
    // 双重保护：即使形状不对，也不要让 apply 崩掉
    if (!data || !Array.isArray(data.waiting)) return;
    this.apply(data);
  },

  apply(data) {
    // ★ 主控令牌变了 = 另一台设备输对了口令夺权。
    //   必须**当场**把本机降级，否则两台手机都以为自己是主控。
    //   比对放在 version 去重之前，保证每次轮询都会检查。
    const token = data.ownerToken || '';
    if (this.data.isOwner && this._ownerToken && token && token !== this._ownerToken) {
      auth.revoke();
      this._ownerToken = token;
      this.setData({ isOwner: false, showMessages: false, ownerTaken: true });
      wx.showModal({
        title: '主控已由其他设备接管',
        content: '另一台设备刚刚输入了主控口令，这台已退回只读。\n\n'
          + '如果那台不是你，请尽快用应急口令处理。',
        showCancel: false, confirmText: '知道了', confirmColor: '#1E1E21'
      });
    } else if (token) {
      this._ownerToken = token;
    }
    // ★ 单调性保护：丢弃比当前版本旧的响应。
    //   网络乱序时（A 的操作响应比 B 的晚到），
    //   旧响应会把看板回滚成旧队列 → 操作员以为「没生效」再点一次
    //   → 触发连跳两首。
    //   云端每次写事务把 version +1（独立自增计数器，不再是 updatedAt 时间戳），
    //   严格单调递增，同毫秒内连续写也不会重复。
    const ver = Number(data.version) || 0;
    if (ver && this._version && ver < this._version) {
      return;   // 过期响应，直接丢弃
    }
    // ★ 轮询去重：version 未变 = 队列没变 → 跳过 setData。
    //   管理端 1.2s 轮询一次，大部分轮次数据根本没动过，
    //   每次都全量 setData 白做渲染。版本号相同直接跳过。
    //   ⚠️ 本页操作后的刷新不依赖这里 —— 操作响应带新 version 会走全量渲染。
    if (ver && this._version === ver) {
      return;
    }
    if (ver) this._version = ver;

    const cur = data.current
      ? Object.assign({}, data.current, { startTimeText: fmt.clock(data.current.startedAt) })
      : null;

    this.setData({
      open: data.open !== false,
      // closedAt > 0 = 开过门又关上了（显示「已结束」）；0 = 从未开门（显示「未开始」）
      started: !!(data.closedAt > 0),
      current: cur,
      waiting: data.waiting.map((x) => Object.assign({}, x, {
        timeText: fmt.clock(x.createdAt)
      })),
      history: data.history.slice(0, 20).map((x) => Object.assign({}, x, {
        timeText: fmt.clock(x.createdAt)
      })),
      // ★ 同步完成 —— 收起「正在同步麦序…」骨架
      loading: false,
      lastSync: fmt.clock(Date.now())
    });
    this.updateElapsed();
  },

  /* ================================================================ */
  /* 计时器：当前演唱已进行时长                                        */
  /* ================================================================ */

  startLiveTimer() {
    this.stopLiveTimer();
    this.liveTimer = setInterval(() => this.updateElapsed(), 1000);
  },

  stopLiveTimer() {
    if (this.liveTimer) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
  },

  updateElapsed() {
    const cur = this.data.current;
    this.setData({ elapsed: cur ? fmt.duration(cur.startedAt) : '00:00' });
  },

  /* ================================================================ */
  /* 操作                                                              */
  /* ================================================================ */

  onFinish() {
    if (this.data.busy || !this.data.current) return;
    // ★ 只有主控能叫号（乐手只能看）
    if (!this.requireOwner('完成演唱')) return;
    this.setData({ busy: true });
    // ★ 同 onNext：带上「我以为唱的是哪首」，防止两台设备同时点「完成」
    //   导致下一首被误判为已完成 → 跳歌。
    api.finish(this.data.current.id).then((data) => {
      this.setData({ busy: false });
      this.apply(data);
      wx.showToast({ title: '已完成，辛苦了', icon: 'success' });
    }).catch((err) => {
      this.setData({ busy: false });
      this.showActionError(err, '操作失败');
      });
  },

  onNext() {
    if (this.data.busy) return;
    // ★ 只有主控能叫号（乐手只能看）
    if (!this.requireOwner('下一首')) return;
    if (!this.data.waiting.length) {
      wx.showToast({ title: '队列已空', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    // ★ 带上「我以为正在唱的是哪首」——
    //   两台设备同时按「下一首」时，云端会拒绝后到的那个，
    //   避免连跳两首（观众的歌被跳过）。
    const expectedId = this.data.current ? this.data.current.id : '';
    api.advance(expectedId).then((data) => {
      this.setData({ busy: false });
      this.apply(data);
      const song = data.current ? data.current.song : '';
      wx.showToast({ title: '现在演唱：' + song, icon: 'none', duration: 1800 });
    }).catch((err) => {
      this.setData({ busy: false });
      this.showActionError(err, '操作失败');
      });
  },

  onCancel(e) {
    const id = e.currentTarget.dataset.id;
    const song = e.currentTarget.dataset.song || '';
    // ★ 只有主控能取消（乐手只能看）
    if (!this.requireOwner('取消点歌')) return;
    wx.showModal({
      title: '取消这条点歌？',
      content: song + ' 将从队列中移除',
      confirmText: '取消',
      confirmColor: '#C7401F',
      success: (res) => {
        if (!res.confirm) return;
        api.cancel(id).then((r) => {
          if (!r.ok) {
            wx.showToast({ title: r.message || '操作失败', icon: 'none' });
            return;
          }
          this.apply(r.list);
          wx.showToast({ title: '已取消', icon: 'none' });
        }).catch((err) => {
          // ★ 必须有 catch —— 云端拒绝时（例如这条已经被别人取消）
          //   api 层会 reject，没有 catch 就是**静默失败**：
          //   用户点了没反应，控制台只有一条未处理的 Promise rejection。
          this.showActionError(err, '取消失败');
          // 刷新一下，让用户看到最新的队列
          this.refresh();
        });
      }
    });
  },

  /* ================================================================ */
  /* 排麦开关（仅主控机）                                             */
  /* ================================================================ */

  /**
   * 开始排麦
   * 观众端从「排麦已结束」恢复为可提交。
   */
  onOpenQueue() {
    if (!this.data.isOwner) {
      wx.showToast({ title: '只有主控机能开启排麦', icon: 'none' });
      return;
    }
    if (this.data.open) {
      wx.showToast({ title: '排麦已经开着', icon: 'none' });
      return;
    }
    if (this.data.busy) return;

    this.setData({ busy: true });
    api.openQueue().then((r) => {
      this.setData({ busy: false });
      if (!r || !r.ok) {
        wx.showToast({ title: (r && r.message) || '开启失败', icon: 'none' });
        return;
      }
      // ⚠️ 队列数据的取法：**云端是扁平结构**（{ ok, open, waiting, ... }），
      //    本地 store 是嵌套结构（{ ok, data: {...} }）。
      //    之前硬写 r.data → 云端模式下 r.data 是 undefined
      //    → apply() 里 Number(data.version) 直接抛 TypeError
      //    → 界面报「Cannot read properties of undefined」，
      //    而云端其实早就写成功了（用户以为失败又点一次）。
      //    → 统一走 applyQueueData() 归一，两种形状都能用。
      this.applyQueueData(r);
      wx.showToast({ title: '已开始排麦，观众可以点歌了', icon: 'none', duration: 1800 });
    }).catch((err) => {
      this.setData({ busy: false });
      this.showActionError(err, '开启失败');
      });
  },

  /**
   * 结束排麦
   * 观众端立即变为不可提交，但已有队列保留 ——
   * 结束时通常还有歌没唱完，看板要能继续「下一首」。
   */
  onCloseQueue() {
    if (!this.data.isOwner) {
      wx.showToast({ title: '只有主控机能结束排麦', icon: 'none' });
      return;
    }
    if (!this.data.open) {
      wx.showToast({ title: '排麦已经结束了', icon: 'none' });
      return;
    }
    if (this.data.busy) return;

    const pending = this.data.waiting.length;
    wx.showModal({
      title: '结束本场排麦？',
      content: pending
        ? '观众将不能再提交点歌。\n\n队列里还有 ' + pending + ' 组没唱，看板仍可继续「下一首」。'
        : '观众将不能再提交点歌。之后想继续，可再点「开始排麦」。',
      confirmText: '结束',
      confirmColor: '#C7401F',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ busy: true });
        api.closeQueue().then((r) => {
          this.setData({ busy: false });
          if (!r || !r.ok) {
            wx.showToast({ title: (r && r.message) || '结束失败', icon: 'none' });
            return;
          }
          this.applyQueueData(r);
          wx.showToast({ title: '已结束排麦', icon: 'none', duration: 1800 });
        }).catch((err) => {
          this.setData({ busy: false });
          this.showActionError(err, '结束失败');
          });
      }
    });
  },

  /* ================================================================ */
  /* 开始新的一场（仅主控机）                                         */
  /* ================================================================ */

  /**
   * 清空舞台，开下一场
   *
   * 为什么这是正式功能而不是调试功能：
   * 每场活动结束都要给下一场腾出干净的队列，
   * 否则观众会看到上一场的歌和自己的排队号。
   *
   * 清空后：当前演唱归零、等待队列清空、历史清空、
   * 排队号从1 重新开始、排麦开关复位为「未开始」。
   */
  onStartNewSession() {
    if (!this.data.isOwner) {
      wx.showToast({ title: '只有主控机能开启新的一场', icon: 'none' });
      return;
    }
    if (this.data.busy) {
      wx.showToast({ title: '操作进行中，请稍候', icon: 'none' });
      return;
    }

    const c = this.data.current;
    const w = this.data.waiting.length;
    const h = this.data.history.length;

    // 什么内容都没有时不必打扰
    if (!c && !w && !h) {
      wx.showToast({ title: '当前已经是空的', icon: 'none' });
      return;
    }

    let tip = '将清空当前舞台：\n\n';
    if (c) tip += '· 正在演唱：《' + c.song + '》\n';
    if (w) tip += '· ' + w + ' 条等待中\n';
    if (h) tip += '· ' + h + ' 条历史记录\n';
    tip += '\n清空后排队号从 1 重新开始，排麦开关会复位为「未开始」，需要你再点一次「开始排麦」。\n\n这个操作无法撤销。';

    wx.showModal({
      title: '开始新的一场？',
      content: tip,
      confirmText: '确认清空',
      cancelText: '再想想',
      confirmColor: '#C7401F',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ busy: true });
        api.startNewSession(false).then((r) => {
          this.setData({ busy: false });
          if (!r || !r.ok) {
            wx.showToast({ title: (r && r.message) || '操作失败', icon: 'none' });
            return;
          }
          // 清空本机记录，避免「我的排队」还留着上一场的歌
          app.clearMine();

          // 队列数据在 r.data 里，返回结构是 { ok, cleared, data }
          this.applyQueueData(r);
          this.setData({ showHistory: false, orderId: '', jumpValue: '' });
          wx.showToast({ title: '新的一场已就绪，请开始排麦', icon: 'none', duration: 2200 });
        }).catch((err) => {
          this.setData({ busy: false });
          console.error('[admin] startNewSession 失败', err);
          wx.showToast({ title: '操作失败，请重试', icon: 'none' });
        });
      },
      fail: (err) => {
        console.error('[admin] showModal 调用失败', err);
      }
    });
  },

/* ================================================================ */
  /* 调整麦序（仅主控机）                                             */
  /* ================================================================ */

  /** 展开 / 收起某条的排序面板 */
  onToggleOrder(e) {
    if (!this.data.isOwner) {
      wx.showToast({ title: '只有主控机能调整麦序', icon: 'none' });
      return;
    }
    const id = e.currentTarget.dataset.id;
    const orderId = this.data.orderId === id ? '' : id;
    this.setData({ orderId, jumpValue: '' });
  },

  onJumpInput(e) {
    const digits = String(e.detail.value).replace(/\D/g, '').slice(0, 2);
    this.setData({ jumpValue: digits });
  },

  /** 上移 / 下移 / 置顶 / 移到底 */
  onMove(e) {
    const id = e.currentTarget.dataset.id;
    const action = e.currentTarget.dataset.action;
    this.doReorder(id, action);
  },

  /** 跳到指定位置 */
  onMoveTo(e) {
    const id = e.currentTarget.dataset.id;
    const to = Number(this.data.jumpValue);
    if (!to) {
      wx.showToast({ title: '请输入目标位置', icon: 'none' });
      return;
    }
    if (to < 1 || to > this.data.waiting.length) {
      wx.showToast({ title: '请输入 1 - ' + this.data.waiting.length + ' 之间的数字', icon: 'none' });
      return;
    }
    this.doReorder(id, 'to', to);
  },

  /** 统一的排序执行 */
  doReorder(id, action, to) {
    if (this.data.busy) return;
    // ★ 只有主控能调麦序（乐手只能看）
    //   这里是所有排序路径的汇合点（onMove / onMoveTo 都走它），
    //   所以守一道就够。
    if (!this.requireOwner('调整顺序')) return;
    this.setData({ busy: true });

    api.reorder(id, action, to).then((r) => {
      this.setData({ busy: false });

      if (!r || !r.ok) {
        wx.showToast({ title: (r && r.message) || '调整失败', icon: 'none' });
        return;
      }
      if (r.unchanged) {
        wx.showToast({ title: '已经在该位置', icon: 'none' });
        return;
      }

      if (r.list) this.apply(r.list);

      const song = (this.data.waiting.find((w) => w.id === id) || {}).song || '';
      const now = (this.data.waiting.find((w) => w.id === id) || {}).position;
      const tip = { top: '已置顶', up: '已上移', down: '已下移', bottom: '已移到底', to: '已移到第 ' + now + ' 位' };
      wx.showToast({ title: tip[action] || '已调整', icon: 'none', duration: 1200 });
      // 调整后自动收起面板，避免遮挡
      this.setData({ orderId: '', jumpValue: '' });
    }).catch((err) => {
      this.setData({ busy: false });
      this.showActionError(err, '调整失败');
      });
  },

  onCall(e) {
    // 长按「叫号」：把序号和昵称复制，方便现场口播
    const { seq, nickname, song } = e.currentTarget.dataset;
    wx.setClipboardData({
      data: '第 ' + seq + ' 号，' + nickname + '，《' + song + '》',
      success() {
        wx.vibrateShort({ type: 'medium' });
        wx.showToast({ title: '已复制叫号内容', icon: 'none' });
      },
      // ★ 同上：隐私接口未声明时会静默失效，必须有兜底提示
      fail() {
        wx.showToast({ title: '复制失败，请手动记录', icon: 'none' });
      }
    });
  },

  onToggleHistory() {
    this.setData({ showHistory: !this.data.showHistory });
  }
});