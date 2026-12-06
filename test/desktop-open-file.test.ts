import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  decodeOpenedText,
  OpenedFileReader,
  OpenedMarkdown,
} from '../src/components/OpenedFileReader';
import { QuickFileDiffView } from '../src/components/quickfile/QuickFileDiffView';
import { buildMarkdownBlocks } from '../src/components/reader/readerMarkdownModel';
import {
  computeIncrementalChangedLines,
  countReadableChars,
  estimateReadingMinutes,
  extractMarkdownSectionPlainText,
  findTextMatches,
  mapChangedLinesToBlocks,
  stripMarkdownToPlainText,
} from '../src/utils/quickFileMarkdown';

test('单文件阅读器保留 UTF-8、带 BOM 的 UTF-16 与空文件，明确报告无效文本', () => {
  for (const bytes of [
    new TextEncoder().encode('观澜'),
    Uint8Array.of(0xef, 0xbb, 0xbf, 0xe8, 0xa7, 0x82, 0xe6, 0xbe, 0x9c),
    Uint8Array.of(0xff, 0xfe, 0xc2, 0x89, 0x9c, 0x6f),
    Uint8Array.of(0xfe, 0xff, 0x89, 0xc2, 0x6f, 0x9c),
  ]) assert.equal(decodeOpenedText(bytes.buffer), '观澜');
  assert.equal(decodeOpenedText(new ArrayBuffer(0)), '');
  assert.throws(() => decodeOpenedText(Uint8Array.of(0xff).buffer), /无法按文本读取/);
  assert.throws(() => decodeOpenedText(Uint8Array.of(65, 0, 66).buffer), /无法按文本读取/);
});

test('单文件 Markdown 渲染标题、强调和代码，且不呈现工作区动作或加载文档引用的网络图片', () => {
  const html = renderToStaticMarkup(createElement(OpenedMarkdown, {
    name: '需求 说明.MD',
    text: '# 项目\n## 计划\n**正文** 及 \x60示例\x60\n![架构图](https://example.invalid/image.png)',
  }));
  assert.match(html, /<h1\b[^>]*>项目<\/h1>/);
  assert.match(html, /<h2\b[^>]*>计划<\/h2>/);
  assert.match(html, /<strong\b[^>]*>正文<\/strong>/);
  assert.match(html, /<code\b[^>]*>示例<\/code>/);
  assert.match(html, /架构图/);
  assert.doesNotMatch(html, /<img\b|标记已读到这里|引用此段/);
  assert.doesNotMatch(html, /\bborder-b\b/, 'H2 去掉通栏灰实线，改用留白分段');
});

test('quickFileMarkdown：小节纯文本提取跳过围栏代码块中的 #，准确计字与查找', () => {
  const sample = [
    '# 主标题',
    '',
    '## 小红书标题（≤20 字）',
    '',
    '**带 AI 穿回 1999**：[测试](https://example.com)',
    '',
    '```python',
    '# 代码注释里的井号不能截断小节',
    'print(1)',
    '```',
    '',
    '最后一行`总结`',
    '',
    '## 下一节',
    '别的内容',
  ].join('\n');

  const extracted = extractMarkdownSectionPlainText(sample, 3);
  assert.ok(extracted.plainText.includes('带 AI 穿回 1999：测试'));
  assert.ok(extracted.plainText.includes('# 代码注释里的井号不能截断小节'));
  assert.ok(extracted.plainText.includes('最后一行总结'));
  assert.ok(!extracted.plainText.includes('别的内容'));
  assert.equal(extracted.charCount, countReadableChars(extracted.plainText));

  assert.equal(stripMarkdownToPlainText('> **引用**：~~旧~~ [新](a.md)'), '引用：旧 新');
  assert.equal(countReadableChars('带AI穿回1999\n'), 9);
  assert.equal(estimateReadingMinutes(401), 2);

  const matches = findTextMatches(sample, 'ai');
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.line, 5);
});

test('quickFileMarkdown：外部增量行精确映射到 Markdown 块级边线', () => {
  const base = '# 标题\n\n第一段\n\n第二段';
  const next = '# 标题\n\n第一段\n\n第二段新增内容';
  const changedLines = computeIncrementalChangedLines(base, next);
  assert.equal(changedLines.has(5), true);

  const blocks = buildMarkdownBlocks(next, {
    files: [],
    sourceFilePath: 'demo.md',
    exactPath: new Map(),
    firstExactIdx: new Map(),
    resolveCache: new Map(),
  });
  const blockLines = mapChangedLinesToBlocks(blocks, changedLines);
  assert.equal(blockLines.has(5), true);

  const html = renderToStaticMarkup(
    createElement(OpenedMarkdown, {
      name: 'demo.md',
      text: next,
      onCopySection: () => {},
      changedBlockLines: blockLines,
    })
  );
  assert.ok(html.includes('data-qf-copy-section="1"'), '标题行挂出复制本节按钮');
  assert.ok(html.includes('data-qf-changed-block="true"'), '新增/修改段落挂出青蓝增量边线钩子');
});

test('OpenedFileReader 与 QuickFileDiffView SSR：一体化顶栏、置顶、工作区归属与 Diff 视图完整挂载', () => {
  const html = renderToStaticMarkup(
    createElement(OpenedFileReader, {
      file: {
        name: '发布文案.md',
        fullPath: 'F:/video/发布文案.md',
        mimeType: 'text/markdown',
        matchedWorkspace: { root: 'F:/video', name: 'video' },
        read: async () => new ArrayBuffer(0),
      },
    })
  );
  assert.ok(html.includes('data-qf-window=""'));
  assert.ok(html.includes('data-qf-topbar=""'));
  assert.ok(html.includes('data-qf-siblings-toggle=""'));
  assert.ok(html.includes('data-qf-open-workspace=""') && html.includes('归属：video'));
  assert.ok(html.includes('data-qf-pin-toggle=""'));

  const diffHtml = renderToStaticMarkup(
    createElement(QuickFileDiffView, {
      baselineText: '第一行\n旧句',
      currentText: '第一行\n新句',
      paperLightMode: true,
      onAcceptBaseline: () => {},
      onClose: () => {},
    })
  );
  assert.ok(diffHtml.includes('data-qf-diff-view=""'));
  assert.ok(diffHtml.includes('新句') && diffHtml.includes('旧句'));
});
