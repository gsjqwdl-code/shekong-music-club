const app = getApp();
const api = require('../../utils/api');
const fmt = require('../../utils/format');
const youpuyue = require('../../utils/youpuyue');

Page({
  /* ★ 2026-11-18：data 里原来有个 open 字段（排麦是否开放），
   *   它**只**用来切页脚按钮的两态文案和配色。
   *   两态现在统一叫「回到首页」、统一红底（按钮**始终可点**，
   *   作用是回首页看顶部横幅的说明），这个字段就没人读了 →
   *   连字段一起去掉，别留一个「看着有用、其实没人读」的变量，
   *   免得下一个人照着它又加回一个状态分支。
   *   （与 app.wxss token 区删掉 --fs-body / --fs-caption / --fs-focus
   *     同一个理由：留着会造成「改了一处、另一处不跟着」的错觉。） */
  data: {
    /** 等待中的本机记录 */
    active: [],
    /** 曾点过但记录已不在队列（被取消 / 换场） */
    gone: false,
    /** ★ 曾点过、现在队列里已经没有了（已唱完 / 已撤回）。
     *   砍掉「历史记录」段之后必须补这个状态 ——
     *   否则观众点过歌、唱完了，打开这一页看到的是「你还没有点歌」，
     *   他会以为歌丢了。这是事实错误，不是措辞问题。 */
    played: false,
    /** ★「轮到你了」横幅：正在演唱的歌是自己的时显示 */
    yourTurn: false,
    /** 轮到你的歌名（横幅文案用） */
    yourTurnSong: '',
    loading: true
  },

  onShow() {
    this.load();
    this.stopPoll = api.startPolling(() => this.load());
    this.unsubscribe = api.subscribe(() => this.load());
    // ★ 订阅降级事件 —— 降级时看到的是本机数据，
    //   多设备不同步，不提示的话会以为「我点的歌不见了」。
    if (!this.unwatchDegraded) {
      this.unwatchDegraded = api.onDegraded(() => {
        wx.showToast({
          title: '云端连接中断，显示的是本机数据',
          icon: 'none',
          duration: 2500
        });
      });
    }
  },

  onHide() { this.cleanup(); },
  onUnload() { this.cleanup(); },

  cleanup() {
    if (this.unwatchDegraded) {
      this.unwatchDegraded();
      this.unwatchDegraded = null;
    }
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
  },

  load() {
    app.restoreLocal();
    api.list().then((data) => {
      const picked = app.pickMine(data);
      const map = (arr) => arr.map((x) => Object.assign({}, x, {
        timeText: fmt.datetime(x.createdAt),
        fromNowText: fmt.fromNow(x.createdAt)
      }));

      // 本机记录过、但当前队列里已找不到 → 歌被取消了或换场了。
      // 这种情况空状态文案不能说「你还没有点歌」，会让人困惑。
      const hadRecords = app.globalData.mineIds.length > 0;

      this.setData({
        // ★ 2026-11-18：这里原来还会往下发一个「排麦是否开放」的状态字段，
        //   但它只服务于页脚按钮的两态 —— 现在两态统一，不再需要，去掉了。
        active: map(picked.waitingMine).concat(picked.currentMine ? map([picked.currentMine]) : []),
        // 有过记录、连历史里都找不到了 → 属于「已失效」（被取消 / 换场）
        gone: hadRecords && picked.mine.length === 0,
        // 点过、现在队列里没有、但历史里有 → 「已经结束了」（唱完 / 撤回）
        played: picked.historyMine.length > 0,
        loading: false
      });

      // ★「轮到你了」提醒：
      //   当前正在唱的歌从「不是我的」变成「是我的」→ 横幅 + 震动。
      //   ⚠️ 必须用上一次的 current id 对比（this._prevCurrentId），
      //   只在**状态翻转的那一次**触发 —— 否则每次轮询都震一下。
      this.checkYourTurn(picked.currentMine, data);
    }).catch(() => {
      this.setData({ loading: false });
    });
  },

  /**
   * 「轮到你了」检测与提醒
   * @param {Object|null} currentMine 当前正在唱的歌中属于本机的
   * @param {Object} data 队列全量数据
   */
  checkYourTurn(currentMine, data) {
    const nowCurrentId = currentMine ? String(currentMine.id) : '';
    // 正在演唱的歌是自己点的 → 横幅持续显示（观众打开页面就能看到）
    const yourTurn = !!(data.current && currentMine);
    this.setData({
      yourTurn,
      yourTurnSong: yourTurn ? String(currentMine.song || '') : ''
    });

    // 只在「从别人的歌变成我的歌」那一刻提醒：
    //   上次 current 不是我的（或空），这次是我的 → 触发
    const prev = this._prevCurrentId || '';
    const flipped = nowCurrentId && prev !== nowCurrentId && yourTurn;
    this._prevCurrentId = nowCurrentId || '';

    if (!flipped) return;
    // 震动提醒：真机上「轮到你了」的触觉反馈
    try { wx.vibrateShort({ type: 'light' }); } catch (e) { /* 低版本无此接口，忽略 */ }
    wx.showToast({
      title: '《' + (currentMine.song || '') + '》轮到你了',
      icon: 'none',
      duration: 2500
    });
  },

  /**
   * 观众自助撤回点歌
   * @param {Object} e 组件事件，e.detail.item 为队列条目
   */
  onRetract(e) {
    const item = e && e.detail && e.detail.item;
    if (!item || !item.id) return;
    wx.showModal({
      title: '撤回点歌',
      content: '确定撤回《' + (item.song || '') + '》吗？撤回后将从等待队列移除。',
      confirmText: '撤回',
      confirmColor: '#B54708',
      cancelText: '再想想',
      success: (res) => {
        if (!res.confirm) return;
        api.retract(item.id).then(() => {
          wx.showToast({ title: '已撤回', icon: 'success' });
          this.load();
        }).catch((err) => {
          // 云端业务拒绝（正在演唱/只能撤自己的/老数据）→ 显示具体原因
          const msg = (err && err.message) || '撤回失败，请重试';
          wx.showModal({
            title: '无法撤回',
            content: msg,
            showCancel: false,
            confirmText: '知道了',
            confirmColor: '#1E1E21'
          });
          this.load();
        });
      }
    });
  },

  /* ---------------------------------------------------------------- */

  onOpenScore(e) {
    youpuyue.open(e.detail.item);
  },

  goIndex() {
    wx.redirectTo({ url: '/pages/index/index' });
  },

  shareAppMessage() {
    return { title: '我的排队状态 · 宁波社恐公益开放麦', path: '/pages/my-queue/my-queue' };
  }
});