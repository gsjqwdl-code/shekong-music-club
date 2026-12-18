/**
 * 「有谱么」联动
 * ------------------------------------------------------------------
 * 已实测（2026-10-20）：
 *   H5 歌曲页https://yopu.co/song#title={歌名}&artist={歌手}  ✅ 精确命中
 *   H5 搜索页  https://yopu.co/explore?q={关键词}            ✅ 常规搜索
 *   曲谱详情https://yopu.co/view/{曲谱id}
 *
 * ⚠️ 旧版用的 https://yopu.co/search?keyword=xxx 是**错误路径**，
 *    打开后无内容、输入框也是空的。已废弃。
 *    （当时注释里写「已实测可用」是错的，实际没验证过 HTTP 状态。）
 *
 * 跳转策略：
 *   1) 优先 scheme 唤起 App 并定位到歌曲
 *   2) 唤起失败 → App 内搜索页（关键词已填好）
 *   3) 再失败 → H5 歌曲页（优先，精确）/ 搜索页（次选）
 *
 * ⚠️ 微信小程序无法直接执行 scheme（会被拦截），且个人主体
 *    不能配业务域名，所以 web-view 打开有谱么在正式版不可用。
 *    当前方案是「复制链接到浏览器 / App 打开」，100% 可用。
 *    若日后升级主体且有谱么愿意加白名单，可改用 web-view。
 */
const config = require('../config/index');

const cfg = config.youpuyue;

/** 填充占位符并编码 */
function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, function (_, key) {
    const v = vars[key];
    return v === undefined || v === null ? '' : encodeURIComponent(v);
  });
}

/** 生成「歌曲 + 歌手」搜索关键词 */
function keywordOf(item) {
  const parts = [];
  if (item && item.song) parts.push(String(item.song).trim());
  if (item && item.artist) parts.push(String(item.artist).trim());
  return parts.join(' ').trim();
}

/**
 * 组装有谱么链接
 * @param {Object} item { song, artist }
 * @returns {Object|null} { url, scheme, searchScheme, web, keyword, webIsSongPage }
 */
function buildLink(item) {
  if (!cfg.enabled || !item) return null;

  const vars = {
    song: item.song || '',
    artist: item.artist || '',
    keyword: keywordOf(item)
  };

  const scheme = cfg.schemeDetailTemplate
    ? fill(cfg.schemeDetailTemplate, vars)
    : fill(cfg.schemeSearchTemplate, vars);
  const searchScheme = fill(cfg.schemeSearchTemplate, vars);

  // 歌曲页优先（能精确命中），但必须要有歌名；
  // 歌名为空时退回搜索页。
  let web = '';
  let webIsSongPage = false;
  if (cfg.webDetailUrl && vars.song) {
    web = fill(cfg.webDetailUrl, vars);
    // 只有歌名没歌手时，去掉空 artist= 参数，URL 更干净
    if (!vars.artist) web = web.replace(/&artist=\s*$/, '');
    webIsSongPage = true;
  }
  if (!web) web = fill(cfg.webSearchUrl, vars);

  return {
    scheme,
    searchScheme,
    web,
    keyword: vars.keyword,
    webIsSongPage
    // ⚠️ 不再有 url 字段 ——
    //   原来会拼出 '/pages/webview/webview?...',
    //   而个人主体小程序**正式版不支持 web-view**，
    //   那一页在正式版必然白屏（官方驳回场景：「页面白屏」）。
    //   → 该页已从 app.json 摘除，走「复制链接」方案。
  };
}

/**
 * 打开有谱么
 * @param {Object} item { song, artist }
 */
function open(item) {
  const link = buildLink(item);
  if (!link) {
    wx.showToast({ title: '谱子功能未开启', icon: 'none' });
    return;
  }
  if (!link.keyword) {
    wx.showToast({ title: '缺少歌曲信息，无法搜索', icon: 'none' });
    return;
  }
  // ★ 统一走「复制链接 / 复制歌名」方案（不依赖 web-view，正式版 100% 可用）。
  //   ⚠️ 旧代码里有 `if (!cfg.canUseWebView) {...} else {...}` 两个分支，
  //     而 config 从未定义 canUseWebView（恒为 undefined → 恒走复制分支），
  //     else 分支是不可达的死代码（即便打开它，个人主体 web-view 也不可用）。
  //     → 已删除死分支，行为不变，少一层误导。
  guide(item);
}

/**
 * 复制 H5 链接（观众没装 App 时可用）
 * @param {Object} item { song, artist }
 */
function copyFallback(item) {
  const link = buildLink(item);
  if (!link) return;
  wx.setClipboardData({
    data: link.web,
    success() {
      wx.showToast({
        title: link.webIsSongPage
          ? '已复制谱子链接，打开即可看到'
          : '已复制搜索链接，打开后查看',
        icon: 'none',
        duration: 2200
      });
    },
    // ★ 必须有 fail 回调 ——
    //   剪切板是隐私接口，若后台「隐私保护指引」没声明「读取你的剪切板」，
    //   微信会**直接禁用**这个接口（不弹窗、不报错），
    //   而 success 也不会被调用 → 用户点了完全没反应
    //   → 审核员会判「控件无响应」。
    //   → 至少给一句提示，别让失败静默。
    fail() {
      wx.showToast({
        title: '复制失败，请手动选择文本',
        icon: 'none',
        duration: 2200
      });
    }
  });
}

/**
 * 引导打开：弹窗让观众选「复制链接」或「复制歌名」
 *
 * ⚠️ web-view 有两个硬限制，务必知悉：
 *   1) 个人主体小程序**不支持** web-view 组件，后台也没有业务域名配置入口；
 *   2) 非个人主体需在后台配置「业务域名」，且域名要 ICP 备案 + 放置校验文件，
 *      而 yopu.co 是第三方域名，我们无法在其根目录放校验文件 —— 意味着
 *      web-view 打开 yopu.co 在正式版几乎必然被拦截。
 *
 * 所以这里的默认策略是「复制链接」而非直接跳转。
 */
function guide(item) {
  const link = buildLink(item);
  if (!link || !link.keyword) {
    wx.showToast({ title: '缺少歌曲信息', icon: 'none' });
    return;
  }

  // 主按钮：复制歌曲页链接，打开后直接看到这首歌的谱子列表。
  // 备选：复制歌名 —— 万一链接打不开，观众自己在有谱么里搜也一样。
  // 复制「歌名 歌手」组合：加上歌手能大幅减少同名歌的误匹配，
  // 代价只是抄起来长一点，这个交换是划算的。
  const searchText = link.keyword;

  wx.showModal({
    title: '查看《' + item.song + '》的谱子',
    content: link.webIsSongPage
      ? '将复制这首歌的谱子链接，在浏览器或「有谱么」App 中打开即可直接看到谱子。\n\n'
        + '若打不开，可复制歌名「' + searchText + '」到有谱么中搜索。'
      : '将复制搜索链接「' + searchText + '」，请在浏览器或「有谱么」App 中打开。',
    confirmText: '复制链接',
    confirmColor: '#1E1E21',
    cancelText: '复制歌名',
    success(res) {
      if (res.confirm) {
        copyFallback(item);
      } else if (res.cancel) {
        wx.setClipboardData({
          data: searchText,
          success() {
            wx.showToast({ title: '已复制：在有谱么中粘贴即可', icon: 'none', duration: 2200 });
          },
          fail() {
            wx.showToast({ title: '复制失败，请手动输入', icon: 'none' });
          }
        });
      }
    }
  });
}

/** 直接拿 H5 搜索链接（调试 / 网页版用） */
function webLinkOf(item) {
  const link = buildLink(item);
  return link ? link.web : '';
}

module.exports = { open, guide, copyFallback, buildLink, keywordOf, webLinkOf };