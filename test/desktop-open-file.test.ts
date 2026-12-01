import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { decodeOpenedText, OpenedMarkdown } from '../src/components/OpenedFileReader';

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
});
