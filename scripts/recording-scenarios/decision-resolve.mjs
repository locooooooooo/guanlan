export default {
  name: 'decision-resolve',
  consoleClean: true,
  steps: [
    { label: '首页待拍板卡可见', waitFor: '[data-brief-card="decision"]', timeoutMs: 30000 },
    { label: '等待原位拍板入口', waitFor: '[data-brief-quick-resolve]', timeoutMs: 20000 },
    { label: '打开快拍表单', click: '[data-brief-quick-resolve]', settleMs: 900 },
    { label: '快拍表单出现', waitFor: '[data-quick-resolve-form]', timeoutMs: 12000 },
    { label: '表单有确认入口', expect: '[data-quick-resolve-submit]' },
    { label: '未提交，Escape 关闭', press: 'Escape', settleMs: 700 },
    { label: '表单已关闭', expectAbsent: '[data-quick-resolve-form]' },
  ],
};
