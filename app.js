const config = require('./config/index');
const api = require('./utils/api');
const auth = require('./utils/auth');
const store = require('./utils/store');

App({
  globalData: {
    /** 本机提交过的点歌 id 列表（无需登录，用本机存储做身份标识） */
    mineIds: [],
    /** 管理端鉴权标记 */
    adminAuthed: false
  },

  onLaunch() {
    this.restoreLocal();
    this.initCloud();

    // ★ 把「本机点歌 id 列表」的读取器交给 store。
    //   本地模式下的「每人限点一首」靠它判定（云端靠 OPENID）。
    //   ⚠️ 必须用注入而不是让 store 反向 require app ——
    //     app → api → store 已经是一条引用链，
    //     store 再 require app 就成了循环依赖。
    store.setMineReader(() => this.globalData.mineIds);
  },

  /**
   * 初始化微信云开发
   * ------------------------------------------------------------------
   * config.cloud.envId 留空时直接跳过，不影响本地演示和提审。
   * 填了环境 ID 后，所有设备的数据就会走云数据库，实现真正联动。
   */
  initCloud() {
    const envId = String(config.cloud.envId || '').trim();
    if (!envId) return;

    if (!wx.cloud) {
      console.error('[app] 当前基础库不支持云开发，请升级到 2.2.3 以上');
      return;
    }

    wx.cloud.init({
      env: envId,
      traceUser: true
    });

    // 云开发会在首次调用时自动拉起实例，冷启动可能稍慢，
    // 这里静默预热一次，减少观众第一次点歌的等待。
    wx.cloud.callFunction({
      name: config.cloud.functionName || 'queue',
      data: { action: 'meta' }
    }).catch(() => {});
  },

  /** 当前数据来源：'cloud' | 'http' | 'local' */
  dataSource() { return api.driver; },

  /** 读取本机数据 */
  restoreLocal() {
    const mine = wx.getStorageSync(config.storageKeys.mine) || [];
    this.globalData.mineIds = Array.isArray(mine) ? mine : [];
    // 鉴权判断统一交给 utils/auth，避免各处重复解析存储结构
    this.globalData.adminAuthed = auth.isAuthed();
  },

  /** 记录本机提交的点歌 id */
  addMine(id) {
    if (!id) return;
    const list = this.globalData.mineIds;
    if (list.indexOf(id) === -1) {
      list.push(id);
      // ⚠️ 限制容量：否则每场活动观众点几十首，
      //    这个数组会无限增长并永久占用 Storage。
      //    超出后丢弃最旧的（它们对应的歌早已不在队列里）。
      const cap = config.mineRecordLimit || 100;
      if (list.length > cap) {
        this.globalData.mineIds = list.slice(list.length - cap);
        wx.setStorageSync(config.storageKeys.mine, this.globalData.mineIds);
        return;
      }
      wx.setStorageSync(config.storageKeys.mine, list);
    }
  },

  /**
   * 清空本机点歌记录
   * 换场时调用：上一场的歌不该留到下一场。
   */
  clearMine() {
    this.globalData.mineIds = [];
    try { wx.removeStorageSync(config.storageKeys.mine); } catch (e) {}
  },

  /** 当前点歌列表中属于本机的部分 */
  pickMine(data) {
    const ids = this.globalData.mineIds;
    if (!ids.length) return { mine: [], currentMine: null, waitingMine: [], historyMine: [] };
    const hit = (it) => ids.indexOf(it.id) > -1;
    return {
      mine: (data.current ? [data.current] : [])
        .concat(data.waiting)
        .concat(data.history)
        .filter(hit),
      currentMine: data.current && hit(data.current) ? data.current : null,
      waitingMine: data.waiting.filter(hit),
      historyMine: data.history.filter(hit)
    };
  },

  /** 数据是否走真实后端 */
  isRemote() { return api.isRemote; }
});