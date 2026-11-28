import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ASSET_ROLE_LABELS,
  ASSET_ROLE_ORDER,
  countAssetsBySemanticRole,
  filterAssetsBySemanticRole,
  isNoiseFilePath,
  semanticRoleOfPath,
} from './assetRoles';

describe('semanticRoleOfPath 五大语义角色', () => {
  it('AGENTS/CLAUDE/LESSONS 类记忆载体判为智能体记忆', () => {
    assert.equal(semanticRoleOfPath('AGENTS.md'), 'memory');
    assert.equal(semanticRoleOfPath('agents.md'), 'memory');
    assert.equal(semanticRoleOfPath('CLAUDE.md'), 'memory');
    assert.equal(semanticRoleOfPath('docs/LESSONS.md'), 'memory');
    assert.equal(semanticRoleOfPath('项目记忆.md'), 'memory');
  });

  it('记忆目录下的文件判为智能体记忆', () => {
    assert.equal(semanticRoleOfPath('memory/lessons.md'), 'memory');
    assert.equal(semanticRoleOfPath('.kiro/记忆/热键约定.md'), 'memory');
    assert.equal(semanticRoleOfPath('.kiro/memory/settings.json'), 'memory');
  });

  it('决策强信号文件名判为人类决策（沿用任务包口径并追加拍板）', () => {
    assert.equal(semanticRoleOfPath('output/决策回执（请勾选后回传）.md'), 'decision');
    assert.equal(semanticRoleOfPath('01-方案文档/待确认事项-07.md'), 'decision');
    assert.equal(semanticRoleOfPath('docs/评审记录.md'), 'decision');
    assert.equal(semanticRoleOfPath('docs/拍板记录-11月.md'), 'decision');
  });

  it('决策目录下的文件判为人类决策', () => {
    assert.equal(semanticRoleOfPath('decisions/2026-11.md'), 'decision');
    assert.equal(semanticRoleOfPath('docs/决策/热键统一.md'), 'decision');
  });

  it('码类格式判为工程源码，契约关键词不抢占', () => {
    assert.equal(semanticRoleOfPath('src/lib.rs', 'rs'), 'engineering');
    assert.equal(semanticRoleOfPath('native/crates/guanlan-core/src/domain/mod.rs', 'rs'), 'engineering');
    assert.equal(semanticRoleOfPath('src/services/apiTypes.ts', 'ts'), 'engineering');
    assert.equal(semanticRoleOfPath('tsconfig.json', 'json'), 'engineering');
  });

  it('无扩展名且未传格式时按文档处理，不用未知二进制冒充工程源码', () => {
    assert.equal(semanticRoleOfPath('docs/架构方案'), 'contract');
    assert.equal(semanticRoleOfPath('LICENSE'), 'business');
  });

  it('架构/契约/协议/接口/约定关键词判为架构与契约', () => {
    assert.equal(semanticRoleOfPath('docs/subsystems/架构与契约.md', 'md'), 'contract');
    assert.equal(semanticRoleOfPath('docs/契约存储设计.md', 'md'), 'contract');
    assert.equal(semanticRoleOfPath('docs/api/说明.md', 'md'), 'contract');
    assert.equal(semanticRoleOfPath('docs/architecture.md', 'md'), 'contract');
    assert.equal(semanticRoleOfPath('docs/storage 契约 v2.md', 'md'), 'contract');
  });

  it('拉丁契约词按词边界匹配，不撞普通单词', () => {
    assert.equal(semanticRoleOfPath('docs/quadrant.md', 'md'), 'business');
    assert.equal(semanticRoleOfPath('docs/供应商 consider.md', 'md'), 'business');
    assert.equal(semanticRoleOfPath('docs/design/tokens.md', 'md'), 'contract');
  });

  it('无关键词的业务文档兜底为业务文档', () => {
    assert.equal(semanticRoleOfPath('README.md', 'md'), 'business');
    assert.equal(semanticRoleOfPath('docs/README.md', 'md'), 'business');
    assert.equal(semanticRoleOfPath('01-方案文档/需求草案.md', 'md'), 'business');
    assert.equal(semanticRoleOfPath('assets/封面.png', 'png'), 'business');
  });

  it('记忆与决策强信号压过格式域', () => {
    assert.equal(semanticRoleOfPath('docs/AGENTS.md', 'md'), 'memory');
    assert.equal(semanticRoleOfPath('docs/决策索引.csv', 'csv'), 'decision');
  });

  it('反斜杠路径与正斜杠同判', () => {
    assert.equal(semanticRoleOfPath('docs\\subsystems\\架构与契约.md', 'md'), 'contract');
    assert.equal(semanticRoleOfPath('output\\决策回执.md'), 'decision');
  });

  it('角色词表覆盖五类且中文标签齐全', () => {
    assert.deepEqual(ASSET_ROLE_ORDER, ['memory', 'decision', 'contract', 'business', 'engineering']);
    assert.equal(ASSET_ROLE_LABELS.memory, '智能体记忆');
    assert.equal(ASSET_ROLE_LABELS.decision, '人类决策');
    assert.equal(ASSET_ROLE_LABELS.contract, '架构与契约');
    assert.equal(ASSET_ROLE_LABELS.business, '业务文档');
    assert.equal(ASSET_ROLE_LABELS.engineering, '工程源码');
  });
});

describe('isNoiseFilePath 噪音文件黑名单', () => {
  it('点开头文件一律算噪音', () => {
    assert.equal(isNoiseFilePath('.gitignore'), true);
    assert.equal(isNoiseFilePath('.gitattributes'), true);
    assert.equal(isNoiseFilePath('.editorconfig'), true);
    assert.equal(isNoiseFilePath('.env'), true);
    assert.equal(isNoiseFilePath('.prettierrc.json'), true);
  });

  it('锁文件与清单算噪音（含 .lock 通配与精确 basename）', () => {
    assert.equal(isNoiseFilePath('bun.lock'), true);
    assert.equal(isNoiseFilePath('bun.lockb'), true);
    assert.equal(isNoiseFilePath('package-lock.json'), true);
    assert.equal(isNoiseFilePath('pnpm-lock.yaml'), true);
    assert.equal(isNoiseFilePath('Cargo.lock'), true);
    assert.equal(isNoiseFilePath('native/crates/guanlan-core/Cargo.lock'), true);
    assert.equal(isNoiseFilePath('poetry.lock'), true);
    assert.equal(isNoiseFilePath('yarn.lock'), true);
  });

  it('构建配置与工具链文件算噪音', () => {
    assert.equal(isNoiseFilePath('tsconfig.json'), true);
    assert.equal(isNoiseFilePath('jsconfig.json'), true);
    assert.equal(isNoiseFilePath('vite.config.ts'), true);
    assert.equal(isNoiseFilePath('tailwind.config.js'), true);
    assert.equal(isNoiseFilePath('package.json'), true);
    assert.equal(isNoiseFilePath('native/Cargo.toml'), true);
    assert.equal(isNoiseFilePath('native/rust-toolchain.toml'), true);
    assert.equal(isNoiseFilePath('Makefile'), true);
    assert.equal(isNoiseFilePath('Dockerfile'), true);
  });

  it('编译产物后缀算噪音', () => {
    assert.equal(isNoiseFilePath('dist/app.min.js'), true);
    assert.equal(isNoiseFilePath('dist/app.min.css'), true);
    assert.equal(isNoiseFilePath('dist/bundle.map'), true);
    assert.equal(isNoiseFilePath('src/__pycache__/mod.pyc'), true);
    assert.equal(isNoiseFilePath('target/release/guanlan.exe'), true);
    assert.equal(isNoiseFilePath('target/release/libcore.so'), true);
    assert.equal(isNoiseFilePath('plugin.wasm'), true);
  });

  it('记忆载体与业务文档、源码不算噪音', () => {
    assert.equal(isNoiseFilePath('AGENTS.md'), false);
    assert.equal(isNoiseFilePath('docs/方案.md'), false);
    assert.equal(isNoiseFilePath('src/lib.rs'), false);
    assert.equal(isNoiseFilePath('styles.css'), false);
    assert.equal(isNoiseFilePath('docs/决策回执.md'), false);
    assert.equal(isNoiseFilePath('assets/封面.png'), false);
  });
});

describe('按语义角色计数与过滤', () => {
  const assets = [
    { relative_path: 'AGENTS.md', format: 'md' },
    { relative_path: 'docs/决策回执.md', format: 'md' },
    { relative_path: 'docs/架构与契约.md', format: 'md' },
    { relative_path: 'README.md', format: 'md' },
    { relative_path: 'src/lib.rs', format: 'rs' },
    { relative_path: 'tsconfig.json', format: 'json' },
  ];

  it('countAssetsBySemanticRole 五类互斥且合计等于总数', () => {
    const counts = countAssetsBySemanticRole(assets);
    assert.deepEqual(counts, {
      memory: 1,
      decision: 1,
      contract: 1,
      business: 1,
      engineering: 2,
    });
    const total = ASSET_ROLE_ORDER.reduce((sum, role) => sum + counts[role], 0);
    assert.equal(total, assets.length);
  });

  it('filterAssetsBySemanticRole 只留该角色', () => {
    const memoryOnly = filterAssetsBySemanticRole(assets, 'memory');
    assert.deepEqual(
      memoryOnly.map((f) => f.relative_path),
      ['AGENTS.md']
    );
    const engineering = filterAssetsBySemanticRole(assets, 'engineering');
    assert.equal(engineering.length, 2);
  });
});
