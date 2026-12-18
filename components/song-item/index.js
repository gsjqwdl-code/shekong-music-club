/**
 * 歌曲条目组件（观众端「我的排队」用）
 * ------------------------------------------------------------------
 * props:
 *   item       队列条目（含 status / position / ahead / etaMinutes）
 *   showSeq    是否显示序号角标
 *   showEta    是否显示预计等待
 *   retractable 是否显示「撤回」按钮（仅观众端等待中的自己的歌）
 */
Component({
  options: { addGlobalClass: true },

  properties: {
    item: { type: Object, value: null },
    showSeq: { type: Boolean, value: true },
    showEta: { type: Boolean, value: true },
    retractable: { type: Boolean, value: false }
  },

  methods: {
    onOpenScore() {
      const item = this.data.item;
      if (!item) return;
      this.triggerEvent('openscore', { item });
    },
    onRetract() {
      const item = this.data.item;
      if (!item) return;
      this.triggerEvent('retract', { item });
    }
  }
});