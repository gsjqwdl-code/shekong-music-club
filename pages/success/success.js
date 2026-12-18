const api = require('../../utils/api');
const fmt = require('../../utils/format');
const youpuyue = require('../../utils/youpuyue');

const app = getApp();

Page({
  data: {
    id: '',
    item: null,
    /** 前方还有几组（提交后乐队端可能变化，这里持续刷新） */
    ahead: 0,
    total: 0,
    /** 首次加载中 —— 避免加载瞬间闪出「找不到这条点歌」 */
    loading: true
  },

  onLoad(query) {
    const id = query.id || '';
    this.setData({ id });
    this.load();
  },

  onShow() {
    this.load();
    this.stopPoll = api.startPolling(() => this.load());
    this.unsubscribe = api.subscribe(() => this.load());
  },

  onHide() { this.cleanup(); },
  onUnload() { this.cleanup(); },

  cleanup() {
    if (this.stopPoll) this.stopPoll();
    if (this.unsubscribe) this.unsubscribe();
  },

  /** 找到本机这条记录并计算实时位置 */
  load() {
    if (!this.data.id) {
      this.setData({ loading: false });
      return;
    }
    api.list().then((data) => {
      const all = (data.current ? [data.current] : [])
        .concat(data.waiting)
        .concat(data.history);
      const item = all.find((x) => x.id === this.data.id);
      // 找不到 = 这条点歌已被取消，或乐队换了场。
      // 不再静默 return（否则整页空白），交给 WXML 显示兜底提示。
      if (!item) {
        this.setData({ item: null, loading: false });
        return;
      }

      const isWaiting = data.waiting.some((x) => x.id === this.data.id);
      this.setData({
        item: Object.assign({}, item, {
          timeText: fmt.datetime(item.createdAt),
          fromNowText: fmt.fromNow(item.createdAt)
        }),
        ahead: isWaiting ? item.ahead : 0,
        total: data.waiting.length,
        loading: false
      });
    }).catch(() => {
      this.setData({ loading: false });
    });
  },

  /* ---------------------------------------------------------------- */

  goMyQueue() {
    wx.redirectTo({ url: '/pages/my-queue/my-queue' });
  },

  goIndex() {
    wx.redirectTo({ url: '/pages/index/index' });
  },

  openScore() {
    if (this.data.item) youpuyue.open(this.data.item);
  },

  copyScore() {
    if (this.data.item) youpuyue.copyFallback(this.data.item);
  },

  shareAppMessage() {
    // 名字较长，分享标题里去掉地名前缀更顺口
    return { title: '我在开放麦排麦，来看看', path: '/pages/index/index' };
  }
});