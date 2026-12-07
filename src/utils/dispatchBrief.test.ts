import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDispatchShortCommand,
  expandCustomLaunchTemplate,
  extractDirectoryRulesFromConstitution,
  parseCustomLaunchTemplateJson,
  sanitizeBranchSlug,
} from './dispatchBrief.ts';

test('sanitizeBranchSlug: 清洗恶意注入标题为安全 ASCII slug', () => {
  const slug = sanitizeBranchSlug('DISP-001', '"; rm -rf / & calc.exe && Fix Auth!');
  assert.match(slug, /^[a-z0-9/-]+$/);
  assert.ok(slug.startsWith('guanlan/disp-001-'));
  assert.ok(slug.length <= 48);
  assert.equal(slug.includes(';'), false);
  assert.equal(slug.includes('&'), false);
  assert.equal(slug.includes(' '), false);

  const cjkFallback = sanitizeBranchSlug('DISP-009', '全中文标题！@#');
  assert.equal(cjkFallback, 'guanlan/disp-009-task');
});

test('extractDirectoryRulesFromConstitution: 自动剔除已废止删除线规则', () => {
  const md = [
    '# 长期记忆',
    '- 新建文档必须放在 docs/ 目录。',
    '- ~~临时报告放在根目录 temp/ 下。~~',
    '- 源码目录 src/utils 下禁止引入 React。',
  ].join('\n');
  const rules = extractDirectoryRulesFromConstitution(md);
  assert.equal(rules.length, 2);
  assert.ok(rules[0].includes('docs/'));
  assert.ok(rules[1].includes('src/utils'));
});

test('buildDispatchShortCommand: 生成包含任务单号与规则的三行短令', () => {
  const cmd = buildDispatchShortCommand({
    dispatchId: 'DISP-007',
    title: '实现认证流程',
    directoryRules: ['新建设计文档放在 docs/01_plan/'],
  });
  const lines = cmd.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].includes('DISP-007'));
  assert.ok(lines[1].includes('docs/01_plan/'));
  assert.ok(lines[2].includes('report_dispatch_result'));
});

test('parseCustomLaunchTemplateJson & expandCustomLaunchTemplate: 拒绝 shell 并正确展开占位符', () => {
  const badShell = parseCustomLaunchTemplateJson('["bash", "-c", "echo {{dispatch_id}}"]');
  assert.equal(badShell.ok, false);

  const badWinShell = parseCustomLaunchTemplateJson('["cmd.exe", "/c", "dir"]');
  assert.equal(badWinShell.ok, false);

  const okRes = parseCustomLaunchTemplateJson(
    '["orca", "worktree", "create", "--branch", "{{branch_slug}}", "--brief", "{{brief_file}}"]'
  );
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    const expanded = expandCustomLaunchTemplate(okRes.args, {
      dispatchId: 'DISP-003',
      root: 'F:/GuanLan',
      branchSlug: 'guanlan/disp-003-auth',
      briefFile: 'C:/Temp/guanlan-dispatches/DISP-003.json',
    });
    assert.deepEqual(expanded, [
      'orca',
      'worktree',
      'create',
      '--branch',
      'guanlan/disp-003-auth',
      '--brief',
      'C:/Temp/guanlan-dispatches/DISP-003.json',
    ]);
  }
});
