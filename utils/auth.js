/**
 * 登录态管理（改版后极简版）
 * ------------------------------------------------------------------
 * ★ 所有口令都在**云端**校验（云函数的 auth 动作），
 *   这个文件不再比对任何明文口令，前端包里也没有任何口令明文。
 *   它只负责：
 *     · 记住本机是不是主控，以及云端下发的主控令牌 ownerToken
 *     · 清除本机缓存（应急页用）
 *
 * 角色只有两种：
 *   viewer —— 默认，观众端首页公开只读，不需要任何口令
 *   owner  —— 输对主控口令，可叫号 / 取消 / 排序 / 开关排麦
 *
 * 应急口令走独立通道：口令门输对后跳应急页，
 * 凭证只存在内存里，不落 Storage，退出页面即失效。
 *
 * ⚠️ ownerToken 不是密钥，只是「主控换人了没」的比对标记，
 *    不含 OPENID，可以安全下发给前端。
 */
const config = require('../config/index');

const KEY = config.storageKeys.auth;   // smyjt_admin_authed

/**
 * 本机缓存 key 全集
 * ★ 「清除本机缓存」只清这些，绝不调用任何云端动作。
 *   云端麦序由「开始新的一场」负责，两个按钮必须分开 ——
 *   否则现场手一滑会把整场麦序清光。
 */
const LOCAL_KEYS = [
  KEY,
  'smyjt_admin_owner',
  config.storageKeys.queue,   // smyjt_queue_v1：本地模拟数据
  config.storageKeys.mine     // smyjt_mine_v1：本机点歌记录
];

function read() {
  try { return wx.getStorageSync(KEY) || null; } catch (e) { return null; }
}

/** 登录态是否过期 */
function isExpired(rec) {
  const days = config.admin.expireDays;
  if (!days) return false;
  if (!rec || !rec.setAt) return true;
  return Date.now() - rec.setAt > days * 24 * 3600 * 1000;
}

/** 当前角色：'viewer' | 'owner' */
function role() {
  const rec = read();
  if (!rec || rec.role !== 'owner' || isExpired(rec)) return 'viewer';
  return 'owner';
}

function isOwner() { return role() === 'owner'; }
function isAuthed() { return isOwner(); }

/** 本机记住的主控令牌 —— 与云端 list 返回的比对，变了就是「主控已被接管」 */
function ownerToken() {
  const rec = read();
  return (rec && rec.ownerToken) || '';
}

/**
 * 登录成功后落本机
 * ★ 只有 role=owner 才持久化；应急凭证不落盘。
 * @param {String} token 云端下发的 ownerToken
 */
function confirmOwner(token) {
  try {
    wx.setStorageSync(KEY, {
      role: 'owner',
      ownerToken: String(token || ''),
      setAt: Date.now()
    });
  } catch (e) {}
  return true;
}

/** 应急凭证：只存内存，不落 Storage */
let _emergencyKey = '';
function setEmergencyKey(code) { _emergencyKey = String(code || '').trim(); }
function emergencyKey() { return _emergencyKey; }

/** 退回观众视角（退出主控 / 被别的设备夺权） */
function revoke() {
  try { wx.removeStorageSync(KEY); } catch (e) {}
  _emergencyKey = '';
}

/**
 * 清除本机缓存（只在应急页里提供）
 * ------------------------------------------------------------------
 * 用途：本机登录态异常时，把这台设备恢复到全新状态
 * （退出主控标记、清掉本机点歌记录与本地模拟队列）。
 *
 * ★ 为什么不放成免口令自助入口：
 *   原本还有「输错 N 次锁死本机」的限制，清缓存是唯一的自救手段，
 *   所以必须在口令门上摆个入口。现在**已经取消输错锁定**，
 *   口令门不再有死锁状态，自助清缓存也就没有存在理由了 ——
 *   那个按钮又丑又占地方，不如整个删掉。
 *
 * ⚠️ 只清 Storage，**绝不**碰云端 queue 文档。
 * @returns {Array<String>} 实际清掉的 key
 */
function clearLocalCache() {
  const cleared = [];
  LOCAL_KEYS.forEach((k) => {
    try { wx.removeStorageSync(k); cleared.push(k); } catch (e) {}
  });
  // 应急凭证留在内存里，清完缓存仍能继续处理；退出页面才失效
  return cleared;
}

module.exports = {
  role, isOwner, isAuthed, isExpired, ownerToken, confirmOwner, revoke,
  setEmergencyKey, emergencyKey,
  clearLocalCache,
  LOCAL_KEYS,
  length: config.admin.length
};
