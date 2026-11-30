import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BrandMark } from '../src/components/BrandMark';
import { TopHeader } from '../src/components/TopHeader';
import { WorkspaceGateModal } from '../src/components/WorkspaceGateModal';
import { WorkspaceSettingsModal } from '../src/components/modals/WorkspaceSettingsModal';
import { EMPTY_WORKSPACE_CONFIG } from '../src/stores/useWorkspaceStore';
import {
  BRAND_ICON_MOTIF,
  BRAND_LONG_DESCRIPTION,
  BRAND_NAME,
  BRAND_NAME_EN,
  BRAND_SHORT_DESCRIPTION,
  BRAND_SLOGAN,
  BRAND_SLOGAN_EN,
  BRAND_SLOGAN_EXTENDED,
  BRAND_SLOGAN_EXTENDED_EN,
  BRAND_SLOGAN_NOTE,
  BRAND_SLOGAN_NOTE_EN,
  BRAND_TITLE_FULL,
} from '../src/utils/brandIdentity';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function decodeRgbaPng(buf: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const idatChunks: Buffer[] = [];
  let pos = 8;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idatChunks));
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    raw.copy(rgba, y * width * 4, y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1));
  }
  return { width, height, rgba };
}

test('品牌口径：司辰中英 Slogan 与「档案在本地」副句是单一出口，不再残留旧文案', () => {
  assert.equal(BRAND_NAME, '观澜');
  assert.equal(BRAND_NAME_EN, 'Guanlan');
  assert.equal(BRAND_SLOGAN, '司辰记时，观澜见脉');
  assert.equal(BRAND_SLOGAN_NOTE, '档案在本地，每次改动与拍板都有迹可循');
  assert.equal(BRAND_SLOGAN_EXTENDED, '司辰记时，观澜见脉 · 档案在本地，每次改动与拍板都有迹可循');
  assert.equal(BRAND_SLOGAN_EN, 'Chronos keeps time. Guanlan reveals the trace.');
  assert.equal(
    BRAND_SLOGAN_NOTE_EN,
    'Your folders stay local — every change and decision stays traceable.'
  );
  assert.equal(
    BRAND_SLOGAN_EXTENDED_EN,
    'Chronos keeps time. Guanlan reveals the trace. Your folders stay local — every change and decision stays traceable.'
  );
  assert.equal(BRAND_TITLE_FULL, '观澜 Guanlan · 司辰记时，观澜见脉');
  assert.ok(BRAND_SHORT_DESCRIPTION.includes(BRAND_SLOGAN));
  assert.ok(BRAND_LONG_DESCRIPTION.includes(BRAND_SLOGAN_NOTE));
  assert.ok(
    BRAND_ICON_MOTIF.includes('文件夹') &&
      BRAND_ICON_MOTIF.includes('粉翼') &&
      BRAND_ICON_MOTIF.includes('沙漏') &&
      BRAND_ICON_MOTIF.includes('朱砂眼'),
    '品牌母题描述应点明粉翼、朱砂眼与沙漏'
  );
  assert.equal(BRAND_ICON_MOTIF.includes('曜石'), false, '品牌母题描述不得残留旧曜石口径');
  assert.equal(BRAND_SLOGAN.includes('可追溯知识工作台'), false);
  assert.equal(BRAND_SLOGAN_NOTE.includes('让每一次演变'), false);
});

test('司辰翼漏银匣徽（粉）SSR 与独立位图标 public/guanlan-logo.png：四档规格完整且收敛为位图单一来源', () => {
  for (const size of ['sm', 'md', 'lg', 'xl'] as const) {
    const html = renderToStaticMarkup(React.createElement(BrandMark, { size }));
    assert.ok(html.includes(`data-brand-mark="${size}"`), `规格 ${size} 应落到 data-brand-mark`);
    assert.ok(
      html.includes('data-brand-motif="folder-hourglass"'),
      '品牌徽应标明文件夹+沙漏母题'
    );
    assert.ok(
      html.includes('data-chronos-emblem="wings-tab-eye"'),
      '品牌徽应标明司辰双翼与折耳朱砂眼元素'
    );
    assert.ok(
      html.includes('aspect-square') && html.includes('shrink-0'),
      '容器必须锁等比防压缩'
    );
    assert.ok(html.includes('src="/guanlan-logo.png"'), '品牌徽应引用官方位图标');
    assert.ok(html.includes('object-contain'), '位图标必须等比内含，不得拉伸');
    assert.equal(html.includes('<svg'), false, '徽标已收敛为位图，不得再内联一份 SVG');
    for (const old of ['#545C78', '#F5F1EA', '#F0F3FB', '#F07440', '#D44E2A']) {
      assert.equal(html.includes(old), false, `不得退回旧曜石朱砂配色 ${old}`);
    }
    assert.equal(html.includes('animate'), false, '品牌徽保持静态');
  }

  const logoPngPath = resolve(repoRoot, 'public/guanlan-logo.png');
  assert.ok(existsSync(logoPngPath), 'public/guanlan-logo.png 应存在');
  const logoPng = readFileSync(logoPngPath);
  assert.equal(logoPng.readUInt32BE(0), 0x89504e47, '官方图标应为 PNG');
  assert.equal(logoPng[25], 6, '官方图标应为带透明通道的 RGBA');
  const logo = decodeRgbaPng(logoPng);
  assert.equal(logo.width, 512, '官方图标应为 512×512');
  assert.equal(logo.height, 512);
  assert.equal(
    existsSync(resolve(repoRoot, 'public/guanlan-logo.svg')),
    false,
    '旧的独立矢量标应退役，徽标收敛为位图单一来源'
  );
});

test('顶栏、首启引导、关于观澜与首页全链路渲染品牌锁头与新 Slogan', () => {
  const header = renderToStaticMarkup(
    React.createElement(TopHeader, {
      activeTab: 'home',
      onSelectTab: () => {},
      searchQuery: '',
      onSearchChange: () => {},
      searchHits: [],
      onSelectSearchHit: () => {},
      unreadFilesCount: 0,
      contextBasketCount: 0,
      eventCount: 0,
      decisions: [],
      onOpenDecision: () => {},
      config: EMPTY_WORKSPACE_CONFIG,
      dataSource: 'loading',
      scanSummary: '',
      dataError: null,
      files: [],
      sidebarFilters: { quickScope: 'all', folder: 'all', semanticRole: 'all', role: 'all', topic: 'all' },
      onUpdateSidebarFilters: () => {},
      onResetSidebarFilters: () => {},
      libraryMode: 'read',
      onLibraryModeChange: () => {},
      onOpenSettings: () => {},
      onOpenMcpConsole: () => {},
      onOpenContextDrawer: () => {},
    })
  );
  assert.ok(header.includes('data-brand-lockup="header"'), '顶栏应渲染统一品牌锁头');
  assert.match(
    header,
    /leading-\[var\(--lh-micro\)\][^>]*>司辰记时，观澜见脉</,
    '顶栏品牌名下方应可见司辰 Slogan，不能只写在 title 里'
  );
  assert.ok(header.includes('data-brand-mark="sm"'), '顶栏品牌徽应使用 sm 规格');
  assert.ok(header.includes('data-chronos-emblem="wings-tab-eye"'), '顶栏应为司辰翼漏徽');
  assert.ok(header.includes('src="/guanlan-logo.png"'), '顶栏品牌徽应引用官方位图标');
  assert.equal(header.includes('观澜 X-Ray'), false);

  const gate = renderToStaticMarkup(
    React.createElement(WorkspaceGateModal, {
      session: {
        status: 'unconfigured',
        endpoint: '',
        root: null,
        workspaceName: null,
        recentWorkspaces: [],
      },
      onPickFolder: () => {},
      onOpenRoot: () => {},
    })
  );
  assert.ok(gate.includes(`欢迎使用${BRAND_NAME}`));
  assert.ok(gate.includes('data-gate-slogan=""'), '首启引导应独立呈献品牌 Slogan 行');
  assert.ok(gate.includes(BRAND_SLOGAN) && gate.includes(BRAND_SLOGAN_NOTE));
  assert.ok(gate.includes('data-brand-mark="lg"'));
  assert.equal(gate.includes('欢迎使用观澜 · 选择本地工作区'), false);

  const about = renderToStaticMarkup(
    React.createElement(WorkspaceSettingsModal, {
      isOpen: true,
      onClose: () => {},
      config: EMPTY_WORKSPACE_CONFIG,
      initialTab: 'about',
    })
  );
  assert.ok(about.includes('data-about-brand-hero=""'), '关于观澜应渲染品牌头图卡');
  assert.ok(about.includes('data-brand-mark="xl"'), '关于观澜品牌头图应使用 xl 规格');
  assert.ok(about.includes(BRAND_SLOGAN) && about.includes(BRAND_SLOGAN_NOTE));

  const home = readFileSync(resolve(repoRoot, 'src/components/HomeView.tsx'), 'utf8');
  assert.ok(
    home.includes('data-brand-slogan') &&
      home.includes('{BRAND_SLOGAN}') &&
      home.includes('{BRAND_SLOGAN_NOTE}'),
    '首页问候下应挂司辰 Slogan 与副句，而不是另写一套文案'
  );
});

test('窗口标题、元数据、安装包描述、中英文 README 与 1024px 桌面源图保持全端一致', () => {
  const html = readFileSync(resolve(repoRoot, 'index.html'), 'utf8');
  assert.ok(html.includes(`<title>${BRAND_TITLE_FULL}</title>`));
  assert.ok(html.includes('href="/guanlan-logo.png"'), 'index.html 应声明官方位图标');
  assert.ok(
    html.includes('<link rel="icon" type="image/png" href="/guanlan-logo.png" />'),
    '浏览器 favicon 应指向官方位图标'
  );
  assert.ok(
    html.includes('name="theme-color" content="#E9CED2"'),
    'theme-color 应匹配粉调品牌底色'
  );
  assert.ok(html.includes(BRAND_SLOGAN_NOTE), 'index.html description 应同步升级后的 Slogan 副句');
  assert.equal(html.includes('可追溯知识工作台'), false);

  const tauri = JSON.parse(
    readFileSync(resolve(repoRoot, 'native/crates/guanlan-desktop/tauri.conf.json'), 'utf8')
  ) as {
    bundle: {
      shortDescription: string;
      longDescription: string;
      windows: { nsis: { installerIcon?: string; uninstallerIcon?: string } };
    };
  };
  assert.equal(tauri.bundle.shortDescription, BRAND_SHORT_DESCRIPTION);
  assert.equal(tauri.bundle.longDescription, BRAND_LONG_DESCRIPTION);
  assert.equal(
    tauri.bundle.windows.nsis.installerIcon,
    'icons/icon.ico',
    'NSIS 安装器图标必须显式指向品牌图标，否则退回 NSIS 默认的地球图标'
  );
  assert.equal(
    tauri.bundle.windows.nsis.uninstallerIcon,
    'icons/icon.ico',
    'NSIS 卸载器图标必须显式指向品牌图标'
  );

  const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
  const readmeEn = readFileSync(resolve(repoRoot, 'README.en.md'), 'utf8');
  assert.ok(
    readme.includes('native/crates/guanlan-desktop/icons/128x128@2x.png'),
    '中文 README 顶部应展示官方品牌 Logo'
  );
  assert.ok(readme.includes(BRAND_SLOGAN) && readme.includes(BRAND_SLOGAN_NOTE));
  assert.ok(
    readmeEn.includes('native/crates/guanlan-desktop/icons/128x128@2x.png'),
    '英文 README 顶部应展示官方品牌 Logo'
  );
  assert.ok(readmeEn.includes(BRAND_SLOGAN_EN) && readmeEn.includes(BRAND_SLOGAN_NOTE_EN));

  const pngBuf = readFileSync(resolve(repoRoot, 'native/crates/guanlan-desktop/app-icon.png'));
  const { width, height, rgba } = decodeRgbaPng(pngBuf);
  assert.equal(width, 1024, '桌面图标源图应为 1024×1024');
  assert.equal(height, 1024);

  const pixelAt = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    return [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]] as const;
  };
  assert.equal(pixelAt(4, 4)[3], 0, '圆角之外应为完全透明');
  const panelPx = pixelAt(250, 600);
  assert.equal(panelPx[3], 255, '文件夹前板应不透明');
  assert.ok(
    panelPx[0] > 200 && panelPx[0] > panelPx[1] && panelPx[0] > panelPx[2],
    `文件夹前板应呈粉调，实得 rgba(${panelPx.join(',')})`
  );
  const eyePx = pixelAt(202, 140);
  assert.equal(eyePx[3], 255, '折耳金环朱砂眼应不透明');
  assert.ok(
    eyePx[0] > 220 && eyePx[1] > 100 && eyePx[1] < 175 && eyePx[2] < 130,
    `折耳核心眼应呈珊瑚朱砂，实得 rgba(${eyePx.join(',')})`
  );
  const sandPx = pixelAt(512, 700);
  assert.equal(sandPx[3], 255, '沙漏流沙应不透明');
  assert.ok(
    sandPx[0] > 240 && sandPx[1] > 215 && sandPx[2] > 140 && sandPx[2] < 215,
    `沙漏流沙应呈铂金暖黄，实得 rgba(${sandPx.join(',')})`
  );
  const wingPx = pixelAt(300, 520);
  assert.equal(wingPx[3], 255, '司辰粉翼应不透明');
  assert.ok(
    wingPx[0] > 200 && wingPx[0] > wingPx[2] && wingPx[1] > 150,
    `沙漏左侧应可见半透明粉翼，实得 rgba(${wingPx.join(',')})`
  );
  const sheetPx = pixelAt(400, 270);
  assert.equal(sheetPx[3], 255, '夹层纸页应不透明');
  assert.ok(
    sheetPx[0] > 230 && sheetPx[1] > 195 && sheetPx[2] > 185,
    `夹层纸页应呈暖白，实得 rgba(${sheetPx.join(',')})`
  );

  const generator = readFileSync(
    resolve(repoRoot, 'native/crates/guanlan-desktop/gen-icon.mjs'),
    'utf8'
  );
  assert.equal(generator.includes('public/assets/aistudio/'), false, '图标生成脚本不应再引用废弃的 aistudio 目录');
  assert.ok(
    generator.includes('public/assets/guanlan-logo-source.png'),
    '图标生成脚本应以原稿为唯一来源'
  );
  assert.ok(
    existsSync(resolve(repoRoot, 'public/assets/guanlan-logo-source.png')),
    '品牌原稿应随仓库入库，保证图标可复现'
  );
});

test('司辰立绘静态资源路径有效且无废弃设计稿 / u12 过程截图目录残留', () => {
  const mascotSrc = readFileSync(
    resolve(repoRoot, 'src/components/ChronosMascotNode.tsx'),
    'utf8'
  );
  const match = mascotSrc.match(/const MASCOT_SRC\s*=\s*'([^']+)'/);
  assert.ok(match, 'ChronosMascotNode.tsx 应声明 MASCOT_SRC 静态资源路径');
  const assetUrl = match[1];
  assert.equal(assetUrl.includes('aistudio'), false, '司辰立绘不应留在 aistudio 导出稿路径下');
  const assetDiskPath = resolve(repoRoot, 'public', assetUrl.replace(/^\/+/, ''));
  assert.ok(existsSync(assetDiskPath), `MASCOT_SRC 指向的静态资源不存在：${assetDiskPath}`);

  assert.equal(
    existsSync(resolve(repoRoot, 'public/assets/aistudio')),
    false,
    '废弃设计稿目录 public/assets/aistudio 不应残留'
  );
  assert.equal(
    existsSync(resolve(repoRoot, 'scripts/visual-baseline/u12')),
    false,
    '废弃过程截图目录 scripts/visual-baseline/u12 不应残留'
  );
});
