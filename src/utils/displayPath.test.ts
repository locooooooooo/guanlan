import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compactHomePath } from './displayPath';

test('本机路径折叠：只替换用户主目录前缀，其余原样保留', () => {
  assert.equal(
    compactHomePath('C:\\Users\\59591\\AppData\\Local\\GuanLan'),
    '~\\AppData\\Local\\GuanLan'
  );
  assert.equal(
    compactHomePath('D:/Users/alice/work/repo'),
    '~/work/repo'
  );
  assert.equal(compactHomePath('/home/alice/.local/share'), '~/.local/share');
  assert.equal(compactHomePath('/Users/alice/Documents'), '~/Documents');
});

test('本机路径折叠：非用户目录、盘符根与空值原样返回', () => {
  assert.equal(compactHomePath('F:\\GuanLan'), 'F:\\GuanLan');
  assert.equal(compactHomePath('/var/tmp/guanlan'), '/var/tmp/guanlan');
  assert.equal(compactHomePath(''), '');
  assert.equal(compactHomePath('   '), '');
  assert.equal(
    compactHomePath('\\\\server\\share\\Users\\alice'),
    '\\\\server\\share\\Users\\alice',
    'UNC 共享路径不折叠'
  );
});
