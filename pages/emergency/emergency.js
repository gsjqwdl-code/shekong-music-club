const auth = require('../../utils/auth');
const api = require('../../utils/api');

/**
 * 应急处理页（开发者应急通道）
 * ------------------------------------------------------------------
 * ★ 没有可见入口：只能在管理端的「解锁」里输入应急口令进入。
 *   凭证只存内存（auth.setEmergencyKey），退出页面即失效，不落 Storage。
 *
 * ★ 清除本机缓存只动 Storage，绝不调用云端清场动作。
 *   两个按钮语义严格分开，避免现场手滑删掉整场麦序。
 */
Page({
  data: {
    ready: false,
    newCode: '',
    busy: false,
    tip: '',
    /** ★ 2026-11-18：提示的成败类型。
        原来成功和失败都写同一个 tip 字段，.em-tip 只有一种灰 →
        「已夺权」和「云端返回错误」长得一模一样，
        主控在应急场景下根本分不清自己到底成功没成功。
        → 拆成 tipType: 'ok' | 'err' | ''，由 wxml 挂不同 class。 */
    tipType: ''
  },

  onLoad() {
    this.setData({ ready: !!auth.emergencyKey() });
  },

  onCodeInput(e) {
    const digits = String(e.detail.value).replace(/\D/g, '').slice(0, 4);
    this.setData({ newCode: digits, tip: '', tipType: '' });
  },

  _run(fn, okText) {
    if (this.data.busy) return;
    this.setData({ busy: true, tip: '', tipType: '' });
    fn().then(() => {
      this.setData({ busy: false, tip: okText, tipType: 'ok' });
      wx.showToast({ title: okText, icon: 'success', duration: 1800 });
    }).catch((err) => {
      const msg = (err && err.message) || '操作失败';
      this.setData({ busy: false, tip: msg, tipType: 'err' });
      wx.showToast({ title: msg, icon: 'none' });
    });
  },

  /** 夺权：把主控位交给这台设备，旧设备会被踢回只读 */
  onClaim() {
    const k = auth.emergencyKey();
    this._run(() => api.emergencyClaim(k), '已夺权');
  },

  /** 清空主控位：谁都不是主控，下一台输对口令的设备即可接管 */
  onClearOwner() {
    const k = auth.emergencyKey();
    wx.showModal({
      title: '清空主控位',
      content: '清空后所有设备都是只读，直到有人重新输入主控口令。队列和点歌记录不受影响。',
      confirmText: '确认清空',
      confirmColor: '#C7401F',
      success: (res) => { if (res.confirm) this._run(() => api.clearOwner(k), '主控位已清空'); }
    });
  },

  /** 修改主控口令：新口令存云端，所有设备下次登录都按新值校验 */
  onSetCode() {
    const code = String(this.data.newCode || '').trim();
    if (!/^\d{4}$/.test(code)) {
      this.setData({ tip: '请输入 4 位数字的新口令', tipType: 'err' });
      return;
    }
    const k = auth.emergencyKey();
    wx.showModal({
      title: '修改主控口令',
      content: '新口令：' + code + '\n\n所有设备下次登录都按新口令校验，请务必记住。',
      confirmText: '确认修改',
      confirmColor: '#C7401F',
      success: (res) => {
        if (res.confirm) this._run(() => api.setOwnerCode(k, code), '口令已修改');
      }
    });
  },

  /** 重置主控口令为默认 8888 */
  onResetCode() {
    const k = auth.emergencyKey();
    wx.showModal({
      title: '重置主控口令',
      content: '把主控口令恢复为默认的 8888。适用于忘记新口令的情况。',
      confirmText: '确认重置',
      confirmColor: '#C7401F',
      success: (res) => {
        if (res.confirm) this._run(() => api.resetOwnerCode(k), '已重置为 8888');
      }
    });
  },

  /**
   * 清除本机缓存 —— 把这台手机恢复成全新状态
   * ⚠️ 只清 Storage，不动云端 queue 文档。
   */
  onClearCache() {
    wx.showModal({
      title: '清除本机缓存',
      content: '只清这台手机上的登录态和本机记录，不会删除云端麦序。\n\n'
        + '用于本机登录态异常时，把这台设备恢复成全新状态。',
      confirmText: '确认清除',
      confirmColor: '#C7401F',
      success: (res) => {
        if (!res.confirm) return;
        const cleared = auth.clearLocalCache();
        this.setData({ tip: '已清除 ' + cleared.length + ' 项本机缓存，本机已恢复全新状态', tipType: 'ok' });
        wx.showToast({ title: '本机缓存已清除', icon: 'success' });
      }
    });
  },

  goBack() {
    wx.navigateBack();
  }
});
