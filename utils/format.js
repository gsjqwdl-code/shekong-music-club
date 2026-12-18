/**
 * 格式化工具
 */

/** 时间戳 -> "刚刚 / 3分钟前 / 21:30" */
function fromNow(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + '分钟前';
  const d = new Date(ts);
  return pad(d.getHours()) + ':' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/** 时间戳 -> "21:30" */
function clock(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/** 时间戳 -> "2026-10-14 21:30" */
function datetime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/** 秒 -> mm:ss */
function duration(startTs, endTs) {
  const s = Math.max(0, Math.floor(((endTs || Date.now()) - startTs) / 1000));
  return pad(Math.floor(s / 60)) + ':' + pad(s % 60);
}

function pad(n) { return n < 10 ? '0' + n : '' + n; }

module.exports = { fromNow, clock, datetime, duration };