"use client";

import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import {
  Download,
  Grip,
  ImagePlus,
  Maximize2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sun,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import type {
  PortalDashboardWidgetLayout,
} from "@/lib/db/schema";
import type {
  DashboardListItem,
  DashboardChartPoint,
  DashboardResult,
} from "@/lib/portal-dashboard";
import {
  normalizeDashboardLayout,
  resolveBoundedDashboardLayouts,
  resolveDashboardLayouts,
} from "@/lib/portal-dashboard";

const GRID_COLUMNS = 12;
const ROW_HEIGHT = 82;
const CHART_COLORS = [
  "#4662d5",
  "#20a776",
  "#e2a031",
  "#d4534f",
  "#7c5cff",
  "#2188a8",
  "#b061b3",
  "#68758a",
];

type LayoutMap = Record<string, PortalDashboardWidgetLayout>;
const EMPTY_LAYOUTS: LayoutMap = {};

function clampLayout(
  layout: PortalDashboardWidgetLayout,
  minimumHeight = 2,
  maxRows = 12,
) {
  const w = Math.min(Math.max(layout.w, 2), GRID_COLUMNS);
  const h = Math.min(Math.max(layout.h, minimumHeight), 8, maxRows);
  return {
    x: Math.min(Math.max(layout.x, 0), GRID_COLUMNS - w),
    y: Math.min(Math.max(layout.y, 0), maxRows - h),
    w,
    h,
  };
}

function gridPointerMetrics(grid: HTMLDivElement, rowHeight: number) {
  const rect = grid.getBoundingClientRect();
  const computed = window.getComputedStyle(grid);
  const renderedScale = grid.offsetWidth ? rect.width / grid.offsetWidth : 1;
  const columnGap = (Number.parseFloat(computed.columnGap) || 0) * renderedScale;
  const rowGap = (Number.parseFloat(computed.rowGap) || 0) * renderedScale;
  const horizontalPadding =
    ((Number.parseFloat(computed.paddingLeft) || 0) +
      (Number.parseFloat(computed.paddingRight) || 0)) *
    renderedScale;
  const contentWidth = rect.width - horizontalPadding;
  const cellWidth =
    (contentWidth - columnGap * (GRID_COLUMNS - 1)) / GRID_COLUMNS;
  return {
    columnStride: cellWidth + columnGap,
    rowStride: rowHeight * renderedScale + rowGap,
  };
}

function BarChart({ points }: { points: DashboardChartPoint[] }) {
  const max = Math.max(...points.map((point) => point.value), 1);

  return (
    <div className="dashboard-bar-chart">
      {points.map((point, index) => (
        <div className="dashboard-bar-row" key={point.label}>
          <span title={point.label}>{point.label}</span>
          <div>
            <i
              style={
                {
                  "--bar-color": CHART_COLORS[index % CHART_COLORS.length],
                  "--bar-width": `${Math.max((point.value / max) * 100, 2)}%`,
                } as CSSProperties
              }
            />
          </div>
          <strong>{point.value.toLocaleString()}</strong>
        </div>
      ))}
    </div>
  );
}

function DonutChart({ points }: { points: DashboardChartPoint[] }) {
  const total = points.reduce((sum, point) => sum + point.value, 0);
  const segments = points.reduce<
    Array<DashboardChartPoint & {
      color: string;
      dasharray: string;
      dashoffset: number;
    }>
  >((items, point, index) => {
    const length = total ? (point.value / total) * 100 : 0;
    const previousLength = items.reduce((sum, item) => {
      const [value] = item.dasharray.split(" ");
      return sum + Number(value);
    }, 0);
    return [
      ...items,
      {
        ...point,
        color: CHART_COLORS[index % CHART_COLORS.length],
        dasharray: `${length} ${100 - length}`,
        dashoffset: 25 - previousLength,
      },
    ];
  }, []);

  return (
    <div className="dashboard-donut-chart">
      <svg aria-hidden="true" viewBox="0 0 42 42">
        <circle className="dashboard-donut-track" cx="21" cy="21" r="15.9" />
        {segments.map((segment) => (
          <circle
            className="dashboard-donut-segment"
            cx="21"
            cy="21"
            key={segment.label}
            r="15.9"
            stroke={segment.color}
            strokeDasharray={segment.dasharray}
            strokeDashoffset={segment.dashoffset}
          />
        ))}
      </svg>
      <div className="dashboard-legend">
        {segments.map((segment) => (
          <div key={segment.label}>
            <i style={{ "--dot-color": segment.color } as CSSProperties} />
            <span title={segment.label}>{segment.label}</span>
            <strong>{segment.value.toLocaleString()}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function TrendChart({ points }: { points: DashboardChartPoint[] }) {
  const chartId = useId().replaceAll(":", "");
  const frameRef = useRef<HTMLDivElement | null>(null);
  const pathRef = useRef<SVGPathElement | null>(null);
  const [chartWidth, setChartWidth] = useState(720);
  const chartHeight = 248;
  const topInset = 22;
  const bottomInset = 38;
  const sideInset = 12;
  const values = points.map((point) => point.value);
  const minimumValue = Math.min(...values, 0);
  const maximumValue = Math.max(...values, 1);
  const valueRange = Math.max(maximumValue - minimumValue, 1);
  const baseline = chartHeight - bottomInset;
  const plotHeight = baseline - topInset;
  const plotWidth = Math.max(chartWidth - sideInset * 2, 1);
  const coordinates = points.map((point, index) => {
    const x =
      points.length === 1
        ? chartWidth / 2
        : sideInset + (index / (points.length - 1)) * plotWidth;
    const y =
      topInset + ((maximumValue - point.value) / valueRange) * plotHeight;
    return { ...point, x, y };
  });
  const linePath = coordinates
    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`)
    .join(" ");
  const areaPath = coordinates.length
    ? `${linePath} L ${coordinates.at(-1)?.x ?? sideInset} ${baseline} L ${
        coordinates[0].x
      } ${baseline} Z`
    : "";
  const mobileLabelIndexes = new Set([
    0,
    Math.round((coordinates.length - 1) / 3),
    Math.round(((coordinates.length - 1) * 2) / 3),
    coordinates.length - 1,
  ]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const updateWidth = () => {
      setChartWidth(Math.max(Math.round(frame.getBoundingClientRect().width), 320));
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const path = pathRef.current;
    if (!path) return;
    const length = path.getTotalLength();
    path.style.setProperty("--trend-path-length", `${length}`);
  }, [linePath]);

  return (
    <div className="dashboard-trend-chart" ref={frameRef}>
      <svg
        aria-hidden="true"
        preserveAspectRatio="none"
        role="img"
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
      >
        <defs>
          <clipPath id={`${chartId}-area-reveal`}>
            <rect className="dashboard-trend-reveal" height={chartHeight} width={chartWidth} />
          </clipPath>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((position) => {
          const y = topInset + position * plotHeight;
          return (
            <line
              className="dashboard-trend-gridline"
              key={position}
              x1={sideInset}
              x2={chartWidth - sideInset}
              y1={y}
              y2={y}
            />
          );
        })}
        <path
          className="dashboard-trend-area"
          clipPath={`url(#${chartId}-area-reveal)`}
          d={areaPath}
        />
        <path
          className="dashboard-trend-line"
          d={linePath}
          ref={pathRef}
          vectorEffect="non-scaling-stroke"
        />
        {coordinates.map((point, index) => (
          <g className="dashboard-trend-point" key={`${point.label}-${index}`}>
            <circle cx={point.x} cy={point.y} r="4.5" vectorEffect="non-scaling-stroke" />
            <title>
              {point.label}: {point.value.toLocaleString()}
            </title>
          </g>
        ))}
        {coordinates.map((point, index) =>
          chartWidth >= 420 || mobileLabelIndexes.has(index) ? (
            <text
              className="dashboard-trend-label"
              key={`label-${point.label}-${index}`}
              textAnchor={
                index === 0 ? "start" : index === coordinates.length - 1 ? "end" : "middle"
              }
              x={point.x}
              y={chartHeight - 10}
            >
              {point.label}
            </text>
          ) : null,
        )}
      </svg>
      <table className="sr-only">
        <caption>Project activity over time</caption>
        <tbody>
          {points.map((point, index) => (
            <tr key={`${point.label}-${index}`}>
              <th scope="row">{point.label}</th>
              <td>{point.value.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecordList({ items }: { items: DashboardListItem[] }) {
  return (
    <div className="dashboard-record-list">
      {items.map((item) => (
        <div className="dashboard-record-list-item" key={item.id}>
          <span title={item.label}>{item.label}</span>
          <small>{item.meta}</small>
        </div>
      ))}
    </div>
  );
}

function DashboardCard({
  item,
  editing,
  onMoveStart,
  onResizeStart,
  contentEditing = false,
  onLabelChange,
  animationIndex = 0,
}: {
  item: DashboardResult;
  editing: boolean;
  onMoveStart?: (event: ReactPointerEvent, id: string) => void;
  onResizeStart?: (event: ReactPointerEvent, id: string) => void;
  contentEditing?: boolean;
  onLabelChange?: (id: string, label: string) => void;
  animationIndex?: number;
}) {
  const style = {
    gridColumn: `${item.layout.x + 1} / span ${item.layout.w}`,
    gridRow: `${item.layout.y + 1} / span ${item.layout.h}`,
    "--dashboard-enter-index": animationIndex,
  } as CSSProperties;

  return (
    <article
      className={`card dashboard-card ${
        item.type === "number" ? "metric-card" : "chart-card"
      } ${editing ? "is-editing" : ""}`}
      data-widget-type={item.type}
      style={style}
    >
      {editing ? (
        <button
          aria-label={`Move ${item.label}`}
          className="dashboard-card-move"
          onPointerDown={(event) => onMoveStart?.(event, item.id)}
          title="Move"
          type="button"
        >
          <Grip size={15} />
        </button>
      ) : null}

      {item.type === "embed" ? (
        <div className="dashboard-embed-widget">
          <span contentEditable={contentEditing} onBlur={(event) => onLabelChange?.(item.id, event.currentTarget.textContent ?? "")} suppressContentEditableWarning>{item.label}</span>
          <iframe
            allow="fullscreen"
            loading="lazy"
            referrerPolicy="no-referrer"
            sandbox="allow-forms allow-popups allow-scripts"
            src={item.embedUrl}
            title={item.label}
          />
        </div>
      ) : item.type === "number" ? (
        <>
          <span contentEditable={contentEditing} onBlur={(event) => onLabelChange?.(item.id, event.currentTarget.textContent ?? "")} suppressContentEditableWarning>{item.label}</span>
          <strong>{item.value}</strong>
        </>
      ) : item.type === "list" ? (
        <>
          <header>
            <div>
              <span contentEditable={contentEditing} onBlur={(event) => onLabelChange?.(item.id, event.currentTarget.textContent ?? "")} suppressContentEditableWarning>{item.label}</span>
              <strong>{item.total.toLocaleString()}</strong>
            </div>
          </header>
          {item.items.length ? (
            <RecordList items={item.items} />
          ) : (
            <p className="dashboard-empty-chart">No records are visible yet.</p>
          )}
        </>
      ) : (
        <>
          <header>
            <div>
              <span contentEditable={contentEditing} onBlur={(event) => onLabelChange?.(item.id, event.currentTarget.textContent ?? "")} suppressContentEditableWarning>{item.label}</span>
              <strong>{item.total.toLocaleString()}</strong>
            </div>
          </header>
          {item.points.length ? (
            item.type === "bar" ? (
              <BarChart points={item.points} />
            ) : item.type === "trend" ? (
              <TrendChart points={item.points} />
            ) : (
              <DonutChart points={item.points} />
            )
          ) : (
            <p className="dashboard-empty-chart">No grouped data yet.</p>
          )}
        </>
      )}

      {editing ? (
        <button
          aria-label={`Resize ${item.label}`}
          className="dashboard-card-resize"
          onPointerDown={(event) => onResizeStart?.(event, item.id)}
          title="Resize"
          type="button"
        >
          <Maximize2 size={14} />
        </button>
      ) : null}
    </article>
  );
}

function PrintPreview({
  items,
  title,
  onClose,
}: {
  items: DashboardResult[];
  title: string;
  onClose: () => void;
}) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const initialLayouts = useMemo(
    () =>
      Object.fromEntries(items.map((item) => [item.id, item.layout])) as LayoutMap,
    [items],
  );
  const [pdfLayouts, setPdfLayouts] = useState<LayoutMap>(initialLayouts);
  const [editing, setEditing] = useState(true);
  const [cardTone, setCardTone] = useState<"light" | "dark">("light");
  const [reportEyebrow, setReportEyebrow] = useState("Dashboard report");
  const [reportTitle, setReportTitle] = useState(title);
  const [reportSubtitle, setReportSubtitle] = useState(new Date().toLocaleDateString());
  const [footerText, setFooterText] = useState("Confidential client report");
  const [textBlocks, setTextBlocks] = useState<Array<{ id: string; text: string }>>([]);
  const [images, setImages] = useState<Array<{ id: string; src: string; alt: string }>>([]);
  const [customizing, setCustomizing] = useState(false);
  const [labelOverrides, setLabelOverrides] = useState<Record<string, string>>({});
  const [pdfZoom, setPdfZoom] = useState(100);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pdfRowLimit = useMemo(
    () =>
      Math.min(
        12,
        Math.max(
          8,
          ...items.map((item) => item.layout.y + item.layout.h),
        ),
      ),
    [items],
  );
  const packedPdfLayouts =
    resolveBoundedDashboardLayouts(
      items.map((item) => ({
        id: item.id,
        type: item.type,
        layout: pdfLayouts[item.id] ?? item.layout,
      })),
      pdfRowLimit,
    ) ?? initialLayouts;
  const previewItems = items.map((item, index) => ({
    ...item,
    label: labelOverrides[item.id] ?? item.label,
    layout: normalizeDashboardLayout(
      packedPdfLayouts[item.id] ?? item.layout,
      item.type,
      index,
    ),
  }));
  const occupiedRows = Math.max(
    ...previewItems.map((item) => item.layout.y + item.layout.h),
    1,
  );
  const printRowHeight = Math.max(42, Math.min(70, Math.floor(760 / occupiedRows)));
  const startPdfInteraction = (
    event: ReactPointerEvent,
    id: string,
    mode: "move" | "resize",
  ) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const grid = gridRef.current;
    const start = packedPdfLayouts[id] ?? initialLayouts[id];
    if (!grid || !start) return;
    const { columnStride, rowStride } = gridPointerMetrics(
      grid,
      printRowHeight,
    );
    const item = items.find((candidate) => candidate.id === id);
    const minimumHeight = item?.type === "number" ? 2 : 4;
    const interactionBase = packedPdfLayouts;
    const startX = event.clientX;
    const startY = event.clientY;

    const move = (pointerEvent: PointerEvent) => {
      const dx = Math.round((pointerEvent.clientX - startX) / columnStride);
      const dy = Math.round((pointerEvent.clientY - startY) / rowStride);
      const requestedLayouts = {
        ...interactionBase,
        [id]: clampLayout(
          mode === "move"
            ? { ...start, x: start.x + dx, y: start.y + dy }
            : { ...start, w: start.w + dx, h: start.h + dy },
          minimumHeight,
          pdfRowLimit,
        ),
      };
      const packed = resolveBoundedDashboardLayouts(
        items.map((candidate) => ({
          id: candidate.id,
          type: candidate.type,
          layout: requestedLayouts[candidate.id] ?? candidate.layout,
        })),
        pdfRowLimit,
        id,
      );
      if (packed) setPdfLayouts(packed);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  return createPortal(
    <div className="dashboard-pdf-modal" role="dialog" aria-modal="true">
      <div className="dashboard-pdf-shell">
        <header className="dashboard-pdf-toolbar">
          <div>
            <strong>PDF preview</strong>
            <span>{title}</span>
          </div>
          <div className="dashboard-pdf-controls">
            <div className="segmented-control" aria-label="PDF card style">
              <button
                aria-pressed={cardTone === "light"}
                className={cardTone === "light" ? "active" : ""}
                onClick={() => setCardTone("light")}
                type="button"
              >
                <Sun size={14} />
                Light cards
              </button>
              <button
                aria-pressed={cardTone === "dark"}
                className={cardTone === "dark" ? "active" : ""}
                onClick={() => setCardTone("dark")}
                type="button"
              >
                Dark cards
              </button>
            </div>
            <button
              className="button secondary"
              onClick={() => setEditing((current) => !current)}
              type="button"
            >
              <SlidersHorizontal size={16} />
              {editing ? "Done arranging" : "Arrange PDF"}
            </button>
            <button
              className="button secondary"
              onClick={() => setPdfLayouts(initialLayouts)}
              type="button"
            >
              <RotateCcw size={16} />
              Reset PDF
            </button>
            <div aria-label="PDF zoom" className="dashboard-pdf-zoom" role="group">
              <button aria-label="Zoom out" disabled={pdfZoom <= 70} onClick={() => setPdfZoom((current) => Math.max(70, current - 10))} type="button"><ZoomOut size={15} /></button>
              <span>{pdfZoom}%</span>
              <button aria-label="Zoom in" disabled={pdfZoom >= 150} onClick={() => setPdfZoom((current) => Math.min(150, current + 10))} type="button"><ZoomIn size={15} /></button>
            </div>
            <button className="button secondary" onClick={() => setCustomizing((current) => !current)} type="button">
              <Type size={16} />
              {customizing ? "Done editing text" : "Edit text"}
            </button>
            {customizing ? (
              <>
                <button className="button secondary" onClick={() => setTextBlocks((current) => [...current, { id: crypto.randomUUID(), text: "New text block" }])} type="button"><Type size={15} /> Add text</button>
                <button className="button secondary" onClick={() => imageInputRef.current?.click()} type="button"><ImagePlus size={15} /> Add image</button>
              </>
            ) : null}
            <button className="button" onClick={() => window.print()} type="button">
              <Download size={16} />
              Download PDF
            </button>
            <button aria-label="Close PDF preview" className="icon-button" onClick={onClose} type="button">
              <X size={17} />
            </button>
          </div>
        </header>
        <input accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" onChange={(event) => {
          const file = event.target.files?.[0];
          if (!file || file.size > 5 * 1024 * 1024 || !file.type.startsWith("image/")) return;
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === "string" && setImages((current) => [...current, { id: crypto.randomUUID(), src: reader.result as string, alt: file.name }]);
          reader.readAsDataURL(file);
          event.target.value = "";
        }} ref={imageInputRef} type="file" />
        <div className="dashboard-print-area">
          <section
            className={`dashboard-pdf-page dashboard-pdf-tone-${cardTone}`}
            style={{ "--pdf-zoom": pdfZoom / 100 } as CSSProperties}
          >
            <div className="dashboard-pdf-safe-frame" aria-hidden="true">
              <span>Bleed / print-safe area</span>
            </div>
            <header className="dashboard-pdf-page-header">
              <p contentEditable={customizing} onBlur={(event) => setReportEyebrow(event.currentTarget.textContent ?? "") } suppressContentEditableWarning>{reportEyebrow}</p>
              <h2 contentEditable={customizing} onBlur={(event) => setReportTitle(event.currentTarget.textContent ?? "") } suppressContentEditableWarning>{reportTitle}</h2>
              <span contentEditable={customizing} onBlur={(event) => setReportSubtitle(event.currentTarget.textContent ?? "") } suppressContentEditableWarning>{reportSubtitle}</span>
            </header>
            {textBlocks.length || images.length ? <div className="dashboard-pdf-custom-content">
              {textBlocks.map((block) => <div className="dashboard-pdf-text-block" key={block.id}><p contentEditable={customizing} onBlur={(event) => setTextBlocks((current) => current.map((item) => item.id === block.id ? { ...item, text: event.currentTarget.textContent ?? "" } : item))} suppressContentEditableWarning>{block.text}</p>{customizing ? <button aria-label="Remove text box" onClick={() => setTextBlocks((current) => current.filter((item) => item.id !== block.id))} type="button"><X size={13} /></button> : null}</div>)}
              {images.map((image) => <figure key={image.id}><Image alt={image.alt} height={400} src={image.src} unoptimized width={800} />{customizing ? <button aria-label="Remove image" onClick={() => setImages((current) => current.filter((item) => item.id !== image.id))} type="button"><X size={13} /></button> : null}</figure>)}
            </div> : null}
            <div
              className={`dashboard-grid dashboard-pdf-grid ${
                editing ? "is-editing" : ""
              }`}
              ref={gridRef}
              style={
                {
                  "--dashboard-row-height": `${printRowHeight}px`,
                } as CSSProperties
              }
            >
              {previewItems.map((item, index) => (
                <DashboardCard
                  animationIndex={index}
                  contentEditing={customizing}
                  editing={editing}
                  item={item}
                  key={item.id}
                  onLabelChange={(id, label) => setLabelOverrides((current) => ({ ...current, [id]: label }))}
                  onMoveStart={(event, id) =>
                    startPdfInteraction(event, id, "move")
                  }
                  onResizeStart={(event, id) =>
                    startPdfInteraction(event, id, "resize")
                  }
                />
              ))}
            </div>
            <footer className="dashboard-pdf-page-footer" contentEditable={customizing} onBlur={(event) => setFooterText(event.currentTarget.textContent ?? "")} suppressContentEditableWarning>{footerText}</footer>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function DashboardReportSurface({
  items,
  title,
  editable = false,
  exportable = false,
  initialLayouts,
  onLayoutChange,
  onSaveLayout,
  onResetLayout,
}: {
  items: DashboardResult[];
  title: string;
  editable?: boolean;
  exportable?: boolean;
  initialLayouts?: LayoutMap;
  onLayoutChange?: (layouts: LayoutMap) => void;
  onSaveLayout?: (layouts: LayoutMap) => Promise<void>;
  onResetLayout?: () => Promise<void>;
}) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [saving, startSaving] = useTransition();
  const [layoutMessage, setLayoutMessage] = useState("");
  const persistedInitialLayouts = initialLayouts ?? EMPTY_LAYOUTS;
  const defaultLayouts = useMemo(
    () => {
      const resolved = resolveDashboardLayouts(items);
      return Object.fromEntries(
        items.map((item, index) => [item.id, resolved[index]]),
      ) as LayoutMap;
    },
    [items],
  );
  const rowLimit = useMemo(
    () =>
      Math.min(
        12,
        Math.max(
          8,
          ...Object.values(defaultLayouts).map(
            (layout) => layout.y + layout.h,
          ),
        ),
      ),
    [defaultLayouts],
  );
  const [savedLayouts, setSavedLayouts] =
    useState<LayoutMap>(persistedInitialLayouts);
  const [draftLayouts, setDraftLayouts] = useState<LayoutMap>({});

  const requestedLayouts = useMemo(
    () => ({ ...defaultLayouts, ...savedLayouts, ...draftLayouts }),
    [defaultLayouts, draftLayouts, savedLayouts],
  );
  const resolvedLayoutMap = useMemo(
    () =>
      resolveBoundedDashboardLayouts(
        items.map((item) => ({
          id: item.id,
          type: item.type,
          layout: requestedLayouts[item.id] ?? item.layout,
        })),
        rowLimit,
      ) ?? defaultLayouts,
    [defaultLayouts, items, requestedLayouts, rowLimit],
  );
  const resolvedItems = items.map((item) => ({
    ...item,
    layout: resolvedLayoutMap[item.id] ?? item.layout,
  }));

  const startInteraction = (
    event: ReactPointerEvent,
    id: string,
    mode: "move" | "resize",
  ) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const grid = gridRef.current;
    const start = resolvedLayoutMap[id] ?? defaultLayouts[id];
    const item = items.find((candidate) => candidate.id === id);
    if (!grid || !start || !item) return;
    const { columnStride, rowStride } = gridPointerMetrics(grid, ROW_HEIGHT);
    const minimumHeight = item.type === "number" ? 2 : 4;
    const interactionBase = resolvedLayoutMap;
    const startX = event.clientX;
    const startY = event.clientY;

    const move = (pointerEvent: PointerEvent) => {
      const dx = Math.round((pointerEvent.clientX - startX) / columnStride);
      const dy = Math.round((pointerEvent.clientY - startY) / rowStride);
      const requested = {
        ...interactionBase,
        [id]: clampLayout(
          mode === "move"
            ? { ...start, x: start.x + dx, y: start.y + dy }
            : { ...start, w: start.w + dx, h: start.h + dy },
          minimumHeight,
          rowLimit,
        ),
      };
      const packed = resolveBoundedDashboardLayouts(
        items.map((candidate) => ({
          id: candidate.id,
          type: candidate.type,
          layout: requested[candidate.id] ?? candidate.layout,
        })),
        rowLimit,
        id,
      );
      if (!packed) return;
      setDraftLayouts(packed);
      onLayoutChange?.(packed);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  const savePersonalLayout = () => {
    const next = resolvedLayoutMap;
    setLayoutMessage("");
    startSaving(async () => {
      try {
        await onSaveLayout?.(next);
        setSavedLayouts(next);
        setDraftLayouts({});
        setEditing(false);
        setLayoutMessage("Layout saved.");
      } catch {
        setLayoutMessage("The layout could not be saved. Try again.");
      }
    });
  };
  const resetLayout = () => {
    setLayoutMessage("");
    startSaving(async () => {
      try {
        await onResetLayout?.();
        setSavedLayouts({});
        setDraftLayouts({});
        setEditing(false);
        onLayoutChange?.(defaultLayouts);
        setLayoutMessage("Layout reset.");
      } catch {
        setLayoutMessage("The layout could not be reset. Try again.");
      }
    });
  };
  const hasPersistentLayout = Boolean(onSaveLayout);
  const toggleEditing = () => {
    if (editing && hasPersistentLayout) {
      setDraftLayouts({});
      setLayoutMessage("");
      setEditing(false);
      return;
    }
    setLayoutMessage("");
    setEditing((current) => !current);
  };

  return (
    <div className="dashboard-surface">
      {(editable || exportable) && items.length ? (
        <div className="page-actions dashboard-actions">
          {editable ? (
            <>
              <button
                className="button secondary"
                disabled={saving}
                onClick={toggleEditing}
                type="button"
              >
                {editing && hasPersistentLayout ? (
                  <X size={16} />
                ) : (
                  <SlidersHorizontal size={16} />
                )}
                {editing
                  ? hasPersistentLayout
                    ? "Cancel"
                    : "Done editing"
                  : "Edit layout"}
              </button>
              {editing && hasPersistentLayout ? (
                <button
                  className="button"
                  disabled={saving}
                  onClick={savePersonalLayout}
                  type="button"
                >
                  <Save size={16} />
                  {saving ? "Saving..." : "Save layout"}
                </button>
              ) : null}
              <button
                className="button secondary"
                disabled={saving}
                onClick={resetLayout}
                type="button"
              >
                <RotateCcw size={16} />
                Reset
              </button>
            </>
          ) : null}
          {exportable ? (
            <button className="button" onClick={() => setPreviewOpen(true)} type="button">
              <Download size={16} />
              Export PDF
            </button>
          ) : null}
        </div>
      ) : null}
      {layoutMessage ? (
        <p
          aria-live="polite"
          className={`dashboard-layout-status ${
            layoutMessage.includes("could not") ? "error" : "success"
          }`}
        >
          {layoutMessage}
        </p>
      ) : null}

      <section
        aria-label={`${title} dashboard`}
        className={`dashboard-grid ${editing ? "is-editing" : ""}`}
        ref={gridRef}
        style={{ "--dashboard-row-height": `${ROW_HEIGHT}px` } as CSSProperties}
      >
        {resolvedItems.map((item, index) => (
          <DashboardCard
            animationIndex={index}
            editing={editing}
            item={item}
            key={item.id}
            onMoveStart={(event, id) => startInteraction(event, id, "move")}
            onResizeStart={(event, id) => startInteraction(event, id, "resize")}
          />
        ))}
      </section>

      {previewOpen ? (
        <PrintPreview
          items={resolvedItems}
          onClose={() => setPreviewOpen(false)}
          title={title}
        />
      ) : null}
    </div>
  );
}
