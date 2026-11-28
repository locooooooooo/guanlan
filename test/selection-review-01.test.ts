import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const readSrc = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

test('纸面划词浮条接线：正文挂浮条、三动作分派到既有能力、写文件动作按桥门控', () => {
  const sectionSrc = readSrc('components/reader/readerMarkdownSection.tsx');
  assert.ok(sectionSrc.includes('<ReaderSelectionBar'), '正文挂划词浮条');
  assert.ok(
    sectionSrc.includes('canWriteFile={Boolean(decisionSaveBridge)}'),
    '转为分歧动作按桌面桥是否在场门控'
  );
  assert.ok(
    sectionSrc.includes("intent.action === 'decision'") &&
      sectionSrc.includes('annotateFromBlock('),
    '转为分歧复用既有批注→决定块插入链'
  );
  assert.ok(
    sectionSrc.includes("intent.action === 'correction'") &&
      sectionSrc.includes('handleAddSectionToContext('),
    '纠偏走证据篮，零文件写入'
  );
  assert.ok(
    sectionSrc.includes("intent.action === 'read_here'") &&
      sectionSrc.includes('onMarkReadHere('),
    '标记已读到这里复用既有水位线入口'
  );

  const barSrc = readSrc('components/reader/readerSelectionBar.tsx');
  assert.ok(barSrc.includes('data-selection-bar=""'), '浮条锚点');
  assert.ok(barSrc.includes('data-selection-action={meta.action}'), '三动作按钮锚点');
  assert.ok(barSrc.includes("document.addEventListener('mouseup'"), '选区落定触发');
  assert.ok(
    barSrc.includes('selectionFactsFromDom'),
    '从 data-event-source-line 反推源行'
  );
});

test('增量阅读边线接线：改章节块画左侧青蓝细线，且不自动推进阅读水位线', () => {
  const sectionSrc = readSrc('components/reader/readerMarkdownSection.tsx');
  assert.ok(
    sectionSrc.includes('changedBlockLines(markdownBlocks as never, changedSectionsOutline)'),
    '边线来自 computeChangedSectionsSinceRead 的章节口径'
  );
  assert.ok(sectionSrc.includes('data-changed-block={block.line}'), '改动块锚点');
  assert.ok(
    sectionSrc.includes('before:bg-[color:var(--sem-iteration)]'),
    '边线取青蓝语义令牌'
  );
  assert.ok(
    !sectionSrc.includes('handleMarkFullyRead('),
    '画边线不得顺手推进已读基线（LESSONS：读到这里不清未读）'
  );
  assert.ok(
    !sectionSrc.match(/changedLines[\s\S]{0,200}onMarkReadHere\(/),
    '边线渲染路径不触发 mark-read-here'
  );
});
