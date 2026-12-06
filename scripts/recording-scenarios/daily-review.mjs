export default {
  name: 'daily-review',
  consoleClean: true,
  steps: [
    { label: '进入全景溯源', click: 'text:全景溯源', settleMs: 1200, waitFor: '[data-review-display-switch]', timeoutMs: 25000 },
    { label: '切到日历模式', click: '[data-review-display="calendar"]', settleMs: 1500, waitFor: '[data-daily-review-calendar]', timeoutMs: 25000 },
    { label: '全年贡献热力图可见', expect: '[data-contribution-heatmap]' },
    { label: '热力图有日期格', expect: '[data-contrib-cell]' },
    { label: '选中一天', click: '[data-calendar-day-cell]', settleMs: 900, waitFor: '[data-calendar-day-detail]', timeoutMs: 12000 },
    { label: '当天明细在场', expect: '[data-calendar-day-detail]' },
  ],
};
