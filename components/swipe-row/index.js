/**
 * 左滑操作行
 * ------------------------------------------------------------------
 * 现场光线暗 / 单手操作，所以：滑动阈值放宽（>40rpx 触发），
 * 未滑动时正常点击内容区，滑动后点击任意处自动收起。
 *
 * 事件：actiontap —— 点击右侧操作按钮
 */
Component({
  options: { addGlobalClass: true },

  properties: {
    /** 操作按钮文案，如「删除」 */
    actionText: { type: String, value: '删除' },
    /** 是否禁用滑动 */
    disabled: { type: Boolean, value: false },
    /** 单个操作按钮宽度(rpx) */
    actionWidth: { type: Number, value: 160 }
  },

  data: {
    offset: 0,
    opened: false
  },

  lifetimes: {
    attached() {
      // getWindowInfo 为新版接口；getSystemInfoSync 已废弃
      let win = null;
      try {
        win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      } catch (e) {
        win = { windowWidth: 375 };
      }
      this._w = win.windowWidth || 375;
      this._unit = this._w / 750;                    // 1rpx = ? px
      this._max = this.data.actionWidth * this._unit; // 按钮宽（px）
      this._startX = 0;
      this._delta = 0;
      this._moved = false;
    }
  },

  methods: {
    onTouchStart(e) {
      if (this.data.disabled) return;
      this._startX = e.touches[0].clientX;
      this._delta = 0;
      this._moved = false;
    },

    onTouchMove(e) {
      if (this.data.disabled) return;
      const dx = e.touches[0].clientX - this._startX;
      if (Math.abs(dx) < 6) return;

      this._moved = true;
      // 向左滑最多露出一个按钮，向右滑则收回
      let offset = (this.data.opened ? -this._max : 0) + dx;
      if (offset > 0) offset = 0;
      if (offset < -this._max) offset = -this._max;
      this.setData({ offset });
    },

    onTouchEnd() {
      if (this.data.disabled || !this._moved) return;
      const opened = this.data.offset < -this._max / 2;
      this.setData({ opened, offset: opened ? -this._max : 0 });
    },

    onTapContent() {
      if (this.data.opened) {
        this.setData({ opened: false, offset: 0 });
      } else {
        this.triggerEvent('contenttap');
      }
    },

    onAction() {
      this.setData({ opened: false, offset: 0 });
      this.triggerEvent('actiontap');
    }
  }
});