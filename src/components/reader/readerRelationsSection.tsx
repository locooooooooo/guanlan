
import React from 'react';
import { Button } from '../ui/primitives';
import type { ReaderCtx } from './useReaderController';

export function ReaderRelationsSection({ ctx }: { ctx: ReaderCtx }) {
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const [selectedEdgeId, setSelectedEdgeId] = React.useState<string | null>(null);
  const {
    subMode,
    paperLightMode,
    activeFile,
    graphHopDepth,
    setGraphHopDepth,
    localGraph,
    onNavigateLinkedFile,
    onChangeRevision,
    onChangeSubMode,
    currentRev,
    onSelectDecision,
  } = ctx;
  if (subMode !== 'relations') return null;
  const nodeLabelById = new Map(localGraph.nodes.map((n) => [n.id, n.label]));
  const truncateGraphText = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return (
    <div
      className={`flex-1 overflow-y-auto p-6 space-y-5 ${
        paperLightMode
          ? 'bg-[#FAF9F5] text-[#1F1E1D]'
          : 'bg-[#101218] text-[#F3F4F8]'
      }`}
    >
      <div className="max-w-5xl mx-auto space-y-4">
        <div
          className={`flex flex-wrap items-center justify-between gap-4 p-4 rounded-lg border ${
            paperLightMode
              ? 'bg-white/90 border-[#E3E0D8]'
              : 'bg-[#171A24] border-white/[0.08]'
          }`}
        >
          <div>
            <h2
              className={`text-sm font-semibold ${
                paperLightMode
                  ? 'text-[#1F1E1D]'
                  : 'text-[#F3F4F8]'
              }`}
            >
              局部关系视图 · 以「{activeFile.title}」为中心
            </h2>
            <p
              className={`text-xs mt-0.5 ${
                paperLightMode ? 'text-[#6E6A61]' : 'text-[#A5A9BC]'
              }`}
            >
              关系图服务于选下一份材料，不替代正文阅读。实线表示显式引用、版本演进或明确决策依据；虚线表示同主题/同任务号分组关联。
            </p>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <Button
              variant={graphHopDepth === 1 ? 'primary' : 'ghost'}
              size="sm"
              onClick={() => setGraphHopDepth(1)}
            >
              默认一跳 (1-Hop)
            </Button>
            <Button
              variant={graphHopDepth === 2 ? 'primary' : 'ghost'}
              size="sm"
              onClick={() => setGraphHopDepth(2)}
              disabled={!localGraph.canExpandTwoHop && graphHopDepth === 1}
            >
              展开二跳 (2-Hop)
            </Button>
          </div>
        </div>

        <div
          className={`rounded-lg border p-4 ${
            paperLightMode
              ? 'border-[#E3E0D8] bg-white/75'
              : 'border-white/[0.08] bg-[#161820]'
          }`}
        >
          <svg
            viewBox="0 0 920 420"
            className={`w-full h-96 rounded border ${
              paperLightMode
                ? 'bg-[#F4F1EA] border-[#E3E0D8]'
                : 'bg-[#12141C] border-white/[0.08]'
            }`}
            role="img"
            aria-label="局部对象一跳与二跳关系图"
          >
            {(() => {
              const center = localGraph.nodes.find((n) => n.hop === 0);
              const leftNodes = localGraph.nodes.filter(
                (n) => n.hop > 0 && (n.kind === 'revision' || n.kind === 'decision')
              );
              const rightNodes = localGraph.nodes.filter(
                (n) => n.hop > 0 && n.kind === 'file'
              );
              const positions = new Map<string, { x: number; y: number }>();
              if (center) positions.set(center.id, { x: 460, y: 210 });

              leftNodes.forEach((n, idx) => {
                const stepY = 360 / Math.max(1, leftNodes.length);
                positions.set(n.id, {
                  x: 155,
                  y: Math.round(45 + idx * stepY + stepY / 2 - 20),
                });
              });

              rightNodes.forEach((n, idx) => {
                const stepY = 360 / Math.max(1, rightNodes.length);
                positions.set(n.id, {
                  x: n.hop === 2 ? 790 : 750,
                  y: Math.round(45 + idx * stepY + stepY / 2 - 20),
                });
              });

              return (
                <>
                  {localGraph.edges.map((edge) => {
                    const p1 = positions.get(edge.source_id);
                    const p2 = positions.get(edge.target_id);
                    if (!p1 || !p2) return null;
                    const midX = (p1.x + p2.x) / 2;
                    const midY = (p1.y + p2.y) / 2;
                    const isSelected = selectedEdgeId === edge.edge_id;
                    return (
                      <g
                        key={edge.edge_id}
                        className="cursor-pointer"
                        onClick={() =>
                          setSelectedEdgeId((prev) =>
                            prev === edge.edge_id ? null : edge.edge_id
                          )
                        }
                      >
                        <line
                          x1={p1.x}
                          y1={p1.y}
                          x2={p2.x}
                          y2={p2.y}
                          stroke={
                            isSelected
                              ? paperLightMode ? '#1F7A45' : '#34d399'
                              : edge.isInferred
                                ? paperLightMode ? '#B4691E' : '#f59e0b'
                                : edge.type === 'decision_basis'
                                  ? paperLightMode ? '#0284c7' : '#38bdf8'
                                  : paperLightMode ? '#948F84' : '#64748b'
                          }
                          strokeWidth={isSelected ? 3 : edge.isInferred ? 1.5 : 2}
                          strokeDasharray={edge.isInferred ? '6,4' : undefined}
                        />
                        <title>{`${edge.label} · ${edge.reason}`}</title>
                        <text
                          x={midX}
                          y={midY - 6}
                          fill={paperLightMode ? '#6E6A61' : '#94a3b8'}
                          fontSize="10"
                          textAnchor="middle"
                        >
                          {edge.label}
                        </text>
                      </g>
                    );
                  })}

                  {localGraph.nodes.map((node) => {
                    const pos = positions.get(node.id);
                    if (!pos) return null;
                    const isCenter = node.hop === 0;
                    const nodeFill = paperLightMode
                      ? isCenter
                        ? '#2A2742'
                        : node.kind === 'decision'
                          ? '#FDF4E7'
                          : '#FFFFFF'
                      : isCenter
                        ? '#0284c7'
                        : node.kind === 'decision'
                          ? '#451a03'
                          : '#1e293b';
                    const nodeStroke = paperLightMode
                      ? isCenter
                        ? '#6D5BD0'
                        : node.kind === 'decision'
                          ? '#D99B52'
                          : '#D8D4C9'
                      : isCenter
                        ? '#7dd3fc'
                        : node.kind === 'decision'
                          ? '#f59e0b'
                          : '#475569';
                    const titleFill = paperLightMode
                      ? isCenter
                        ? '#FAF9F5'
                        : node.kind === 'decision'
                          ? '#7C4A15'
                          : '#1F1E1D'
                      : '#f8fafc';
                    const subFill = paperLightMode
                      ? isCenter
                        ? '#D8D4EC'
                        : '#6E6A61'
                      : isCenter
                        ? '#e0f2fe'
                        : '#94a3b8';
                    return (
                      <g
                        key={node.id}
                        transform={`translate(${pos.x - 85}, ${pos.y - 24})`}
                        className="cursor-pointer"
                        onClick={() => {
                          if (node.kind === 'file' && node.id !== activeFile.file_id) {
                            onNavigateLinkedFile(node.id, {
                              fileId: activeFile.file_id,
                              revisionId: currentRev.revision_id,
                              title: activeFile.title,
                            });
                          } else if (node.kind === 'decision') {
                            onSelectDecision(node.id);
                          } else if (node.kind === 'revision') {
                            onChangeRevision(node.id);
                            onChangeSubMode('read');
                          }
                        }}
                      >
                        <title>{`${node.label} · ${node.subLabel}`}</title>
                        <rect
                          width="170"
                          height="48"
                          rx="8"
                          fill={nodeFill}
                          stroke={nodeStroke}
                          strokeWidth={isCenter ? '2' : '1.5'}
                        />
                        <text
                          x="85"
                          y="20"
                          fill={titleFill}
                          fontSize="11"
                          fontWeight="600"
                          textAnchor="middle"
                        >
                          {truncateGraphText(node.label, 16)}
                        </text>
                        <text
                          x="85"
                          y="36"
                          fill={subFill}
                          fontSize="9.5"
                          textAnchor="middle"
                        >
                          {truncateGraphText(node.subLabel, 22)}
                        </text>
                      </g>
                    );
                  })}
                </>
              );
            })()}
          </svg>

          <div className="mt-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {(() => {
                const selected = localGraph.edges.find((e) => e.edge_id === selectedEdgeId);
                if (!selected) return null;
                const srcLabel = nodeLabelById.get(selected.source_id) ?? '关联节点';
                const dstLabel = nodeLabelById.get(selected.target_id) ?? '关联节点';
                return (
                  <div
                    data-relation-selected-evidence=""
                    className={`w-full p-2.5 rounded border text-xs ${
                      paperLightMode
                        ? 'bg-[#F3FAF5] border-[#BFE3CF]'
                        : 'bg-[#12201A] border-[#1F7A45]'
                    }`}
                  >
                    <span
                      className={`font-semibold ${
                        paperLightMode ? 'text-[#1F6E52]' : '#34d399'
                      }`}
                    >
                      {srcLabel} → {dstLabel}
                    </span>
                    <span
                      className={`ml-2 ${
                        paperLightMode ? 'text-[#6E6A61]' : 'text-[#A5A9BC]'
                      }`}
                    >
                      {selected.reason}
                      {selected.locator ? `（原文 L${selected.locator.startLine}）` : ''}
                    </span>
                  </div>
                );
              })()}
              <button
                type="button"
                data-relation-details-toggle=""
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((v) => !v)}
                className={`cursor-pointer text-xs font-semibold ${
                  paperLightMode ? 'text-[#1F1E1D]' : 'text-[#F4F3EE]'
                }`}
              >
                {detailsOpen
                  ? '收起明细 ▲'
                  : `关系证据与方向明细（共 ${localGraph.edges.length} 条连线 · 节点上限 80）▼`}
              </button>
            </div>
            {detailsOpen && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {localGraph.edges.map((edge) => {
                const srcLabel = nodeLabelById.get(edge.source_id) ?? '关联节点';
                const dstLabel = nodeLabelById.get(edge.target_id) ?? '关联节点';
                return (
                <div
                  key={edge.edge_id}
                  className={`p-2.5 rounded border text-xs flex flex-col gap-1 ${
                    paperLightMode
                      ? 'bg-white border-[#E3E0D8]'
                      : 'bg-[#1D202C] border-white/[0.08]'
                  }`}
                  title={`${srcLabel} → ${dstLabel}`}
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`font-semibold ${
                        paperLightMode ? 'text-[#9A6A45]' : 'text-[#F0BA7B]'
                      }`}
                    >
                      {edge.label} ({edge.isInferred ? '虚线推断/同组' : '实线显式证据'})
                    </span>
                    {edge.locator && (
                      <span
                        className={`font-mono text-[length:var(--text-micro)] leading-[var(--lh-micro)] tabular-nums ${
                          paperLightMode ? 'text-[#6E6A61]' : 'text-[#9EA3B5]'
                        }`}
                      >
                        原文 L{edge.locator.startLine}
                      </span>
                    )}
                  </div>
                  <p
                    className={
                      paperLightMode
                        ? 'text-[#6E6A61]'
                        : 'text-[#A5A9BC]'
                    }
                  >
                    {edge.reason}
                  </p>
                </div>
                );
              })}
            </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

