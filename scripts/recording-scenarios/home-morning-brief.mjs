export default {
  name: 'home-morning-brief',
  consoleClean: true,
  steps: [
    { label: '首页晨报可见', waitFor: '[data-home-brief]', timeoutMs: 30000 },
    { label: '单焦气泡舞台在场', expect: '[data-home-bubble-stage]' },
    { label: '切到下一条气泡', click: '[data-home-bubble-next]', settleMs: 700 },
    { label: '气泡仍在（单焦约束）', expect: '[data-home-bubble-stage]' },
    { label: '展开全部概览', click: 'text:展开全部概览', settleMs: 900 },
    { label: '概览出现待拍板卡', waitFor: '[data-brief-card="decision"]', timeoutMs: 12000 },
    { label: '概览显示待拍板文案', expectText: '待拍板' },
    { label: '回到单焦气泡', click: '[data-home-back-to-bubble]', settleMs: 800 },
    { label: '回到气泡后仍在首页', expect: '[data-home-bubble-stage]' },
  ],
};
