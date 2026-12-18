/**
 * 极简事件总线
 * ------------------------------------------------------------------
 * 队列数据变化时广播，页面 onShow 之外也能即时刷新，
 * 模拟「观众端提交 → 乐队端立刻看到」的效果。
 */
const handlers = {};

function on(event, fn) {
  (handlers[event] = handlers[event] || []).push(fn);
  return () => off(event, fn);
}

function off(event, fn) {
  const list = handlers[event];
  if (!list) return;
  const i = list.indexOf(fn);
  if (i > -1) list.splice(i, 1);
}

function emit(event, payload) {
  (handlers[event] || []).slice().forEach((fn) => {
    try { fn(payload); } catch (e) { console.error('[bus]', e); }
  });
}

module.exports = { on, off, emit };