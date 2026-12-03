import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState,
} from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { api } from '../lib/api';
import { markerColor, markerGlyph, markerIcon, markerLabel } from '../lib/markers';
import type { DecorSelection, Frame, LaidOutNode, Layout, LiveEditPhase, Side, Snapshot, Structure } from '../lib/types';

export interface MapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  fit: () => void;
  reset: () => void;
  setZoom: (scale: number) => void;
  /** Open the in-place title editor (F2 / 编辑主题). */
  edit: (id: string) => void;
}

interface Props {
  layout: Layout;
  /** 只读模式：左键在任意位置拖拽平移，节点仍可选中，但不接受任何编辑手势。 */
  readOnly?: boolean;
  selected: string | null;
  /** All box-selected / Ctrl-clicked topics (XMind's multi-selection). */
  selectedIds: string[];
  fitKey: string;
  onSelect: (id: string | null, additive?: boolean) => void;
  onSelectMany: (ids: string[]) => void;
  /** The shell owns the menu tree; the canvas only reports the anchor. */
  onContextMenu: (clientX: number, clientY: number, topicId: string | null) => void;
  /** Clicking one in-box marker opens the shipped "same-group" popover. */
  onMarkerClick: (topicId: string, marker: string, anchor: { x: number; y: number }) => void;
  /** Which marker chip currently owns the open popover. */
  activeMarker: { topicId: string; marker: string } | null;
  /** The artwork of an image topic is a separate selectable object. */
  selectedImage: string | null;
  onImageSelect: (topicId: string | null) => void;
  onImageContextMenu: (clientX: number, clientY: number, topicId: string) => void;
  onAction: (cmd: string, args?: Record<string, unknown>) => Promise<Snapshot | null>;
  /** Live edit session: each `text` phase asks the backend to re-layout. */
  onLiveEdit: (phase: LiveEditPhase, id: string, title: string | null) => Promise<Snapshot | null>;
  /** True while the user is picking the second end of a 联系. */
  linkPick: boolean;
  onLinkTarget: (id: string) => void;
  selectedDecor: DecorSelection | null;
  onDecorSelect: (value: DecorSelection | null) => void;
  onDecorRename: (selection: DecorSelection, current: string) => void;
  /** Drag one end of a 概要 / 外框: the range snaps to whole siblings. */
  onDecorRange: (kind: 'boundary' | 'summary', id: string, startId: string, endId: string) => void;
  /** Click the page badge on a topic that carries a note. */
  onOpenNote?: (id: string) => void;
  /** Click a 标签 pill: the shell opens its inline editor next to it. */
  onLabelClick?: (id: string, index: number, rect: { left: number; top: number; bottom: number }) => void;
  onScale?: (scale: number) => void;
  /** Report pan / zoom so shell overlays can stay anchored to a topic. */
  onViewChange?: (view: View) => void;
}

interface View { scale: number; tx: number; ty: number }

/** Width of the always-visible scrollbar gutters (XMind's Windows chrome). */
const SCROLL_SIZE = 10;
/** Extra navigable space around the map, in screen px. It keeps both bars
 *  draggable even when the whole map fits on screen (e.g. at 10% zoom). */
const SCROLL_OVER = 160;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

/** Where a dragged topic would land if the pointer were released now. */
interface DropPreview {
  id: string;
  /** Ghost rectangle in stage coordinates. */
  x: number;
  y: number;
  w: number;
  h: number;
  target: string | null;
  /** The topic under the pointer (the insertion bar hugs it). */
  at: string | null;
  mode: 'child' | 'before' | 'after' | 'free';
  index: number;
  /** The dragged topic plus its subtree: dimmed, never a drop target. */
  subtree: string[];
}

/** Ids of `id` and everything below it — a topic cannot be dropped inside itself. */
function collectSubtree(nodes: LaidOutNode[], id: string): string[] {
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = children.get(node.parentId);
    if (list) list.push(node.id); else children.set(node.parentId, [node.id]);
  }
  const out = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const child of children.get(current) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return [...out];
}

/** Topmost topic under a stage-space point (cells are not drop targets). */
function hitTopic(nodes: LaidOutNode[], point: { x: number; y: number }, blocked: Set<string>) {
  let best: LaidOutNode | null = null;
  for (const node of nodes) {
    if (node.cell || blocked.has(node.id)) continue;
    if (point.x < node.x - 2 || point.x > node.x + node.width + 2) continue;
    if (point.y < node.y - 2 || point.y > node.y + node.height + 2) continue;
    if (!best || node.width * node.height < best.width * best.height) best = node;
  }
  return best;
}

/** Structures whose children stack along x instead of y. 矩阵图 is *not* one of
 *  them: its level-2 topics sit in a column to the right of the level-1 label. */
const VERTICAL_STRUCTURES: Structure[] = [
  'orgDown', 'orgUp', 'timeline', 'braceRight', 'braceLeft', 'treeTable',
];
const isVerticalStructure = (structure: Structure) => VERTICAL_STRUCTURES.includes(structure);

/** Connector anchor on the side `from` grows its children from. */
function childAnchor(from: LaidOutNode, structure: Structure, prefer: Side) {
  const vertical = isVerticalStructure(structure);
  if (vertical) {
    const down = structure !== 'orgUp';
    return {
      x: from.x + from.width / 2,
      y: down ? from.y + from.height : from.y,
      axis: 'v' as const,
      dir: down ? 1 : -1,
    };
  }
  const right = from.depth === 0 ? prefer !== 'left' : from.side !== 'left';
  return {
    x: right ? from.x + from.width : from.x,
    y: from.y + from.height / 2,
    axis: 'h' as const,
    dir: right ? 1 : -1,
  };
}

interface Anchor { x: number; y: number; axis: 'h' | 'v'; dir: number }

/** Y where a horizontal branch meets a topic.  Mirrors `layout.rs::branch_anchor_y`:
 *  a filled shape is met at its box centre, while 下划线 / 双下划线 are met on
 *  their full-width rule at the box bottom.  The fold disc sits on this same
 *  point, so it must follow the shape instead of always using the box centre. */
function branchAnchorY(node: LaidOutNode): number {
  return node.style.underline ? node.y + node.height : node.y + node.height / 2;
}

/** First point of a layout connector (`M x y …`), in canvas coordinates.
 *  Tapered branches widen their polygon by half a stroke width, so the first
 *  point can be a couple of px off the true anchor — enough to decide the
 *  axis, not enough to place the disc on. */
function connectorStart(path: string): { x: number; y: number } | null {
  const m = /^M\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)/.exec(path.trim());
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

/** Where the branch to a topic's children leaves it — the 折叠 disc sits there.
 *  XMind draws the disc centred 12px out along the first branch, so the line
 *  appears to start at the disc instead of at the topic's edge.
 *
 *  The axis must come from the *real* connector, not from a child's position.
 *  The old code compared |dx| with |dy| between the first child's centre and
 *  the topic's anchor: on a tall 贴纸 card (and on 下划线 topics, whose anchor
 *  is the box bottom) the children sit far above that anchor, so |dy| won and
 *  the disc landed on TOP of the topic instead of at its 外伸线 start. */
function foldAnchor(node: LaidOutNode, layout: Layout): Anchor {
  const midX = node.x + node.width / 2;
  const midY = node.y + node.height / 2;
  const horizontal = (dir: number): Anchor => ({
    x: dir > 0 ? node.x + node.width : node.x,
    y: branchAnchorY(node), axis: 'h', dir,
  });
  const vertical = (dir: number): Anchor => ({
    x: midX, y: dir > 0 ? node.y + node.height : node.y, axis: 'v', dir,
  });

  const edge = layout.edges.find((item) => item.from === node.id);
  const start = edge ? connectorStart(edge.path) : null;
  if (start) {
    // A connector leaves through a box edge.  Horizontal wins deliberately:
    // an 下划线 branch also starts at the bottom Y, yet still grows sideways.
    const EPS = 3;
    if (Math.abs(start.x - node.x) <= EPS) return horizontal(-1);
    if (Math.abs(start.x - (node.x + node.width)) <= EPS) return horizontal(1);
    if (Math.abs(start.y - (node.y + node.height)) <= EPS) return vertical(1);
    if (Math.abs(start.y - node.y) <= EPS) return vertical(-1);
    // Custom structural anchor away from the box edges: follow the direction
    // it actually points in instead of guessing from a child's centre.
    if (Math.abs(start.y - midY) > Math.abs(start.x - midX)) {
      return vertical(start.y >= midY ? 1 : -1);
    }
    return horizontal(start.x >= midX ? 1 : -1);
  }

  // Folded: the children and their connectors are gone, so fall back to the
  // skeleton's growth direction.
  if (isVerticalStructure(layout.structure)) {
    return vertical(layout.structure === 'orgUp' ? -1 : 1);
  }
  return horizontal(node.side === 'left' ? -1 : 1);
}


/** The same 曲线 law the layout uses, so the prediction reads as the real line. */
function predictCurve(anchor: Anchor, end: { x: number; y: number }): string {
  if (anchor.axis === 'h') {
    const dx = end.x - anchor.x;
    return `M ${anchor.x} ${anchor.y} C ${anchor.x + dx * 0.75} ${anchor.y}, ${end.x - dx * 0.5} ${end.y}, ${end.x} ${end.y}`;
  }
  const dy = end.y - anchor.y;
  return `M ${anchor.x} ${anchor.y} C ${anchor.x} ${anchor.y + dy * 0.75}, ${end.x} ${end.y - dy * 0.5}, ${end.x} ${end.y}`;
}

/** Dash pattern → `stroke-dasharray`, matched to `ARROWLINEPATTERN`. */
function dashArray(pattern: string | null): string | undefined {
  switch (pattern) {
    case 'dash': case 'handdrawn-dash': return '5 4';
    case 'dot': case 'handdrawn-dot': return '1.5 3';
    // Zero-length dashes + the group's round linecap paint true round dots.
    case 'round-dot': return '0 4';
    case 'dash-dot': case 'dashdot': return '6 3 1.5 3';
    case 'dash-dot-dot': return '6 3 1.5 3 1.5 3';
    case 'hand-drawn-dash': return '4 3';
    case 'hand-drawn-solid': case 'handdrawn-solid': return undefined;
    default: return undefined;
  }
}

/**
 * Hand-drawn fill textures. XMind stores them in `fill-pattern` (see
 * `renderer/2907.js`: HACHURE / CROSSING / ZIGZAG plus the `-thin` and
 * `-left-hand` variants) and paints them as strokes of the topic colour over a
 * white base. `solid` and `solid-hand-drawn` keep the plain fill.
 */
interface HatchSpec {
  /** `line` = parallel strokes, `cross` = two directions, `zigzag` = sawtooth. */
  kind: 'line' | 'cross' | 'zigzag';
  angle: number;
  /** Pattern tile size in px. */
  gap: number;
  weight: number;
}

function fillHatch(pattern: string): HatchSpec | null {
  switch (pattern) {
    case 'hachure': return { kind: 'line', angle: 45, gap: 8, weight: 1.2 };
    case 'hachure-thin': return { kind: 'line', angle: 45, gap: 7, weight: 0.7 };
    case 'hachure-left-hand': return { kind: 'line', angle: -45, gap: 8, weight: 1.2 };
    case 'zigzag': return { kind: 'zigzag', angle: 0, gap: 9, weight: 1.2 };
    case 'zigzag-left-hand': return { kind: 'zigzag', angle: 180, gap: 9, weight: 1.2 };
    case 'crossing': return { kind: 'cross', angle: 45, gap: 9, weight: 1.1 };
    case 'crossing-thin': return { kind: 'cross', angle: 45, gap: 8, weight: 0.6 };
    default: return null;
  }
}

/** Pattern body for one tile; drawn in `color` over white, like the shipped app. */
function hatchTile(spec: HatchSpec, color: string): React.ReactNode {
  const g = spec.gap;
  const common = { stroke: color, strokeWidth: spec.weight, strokeLinecap: 'round' as const };
  if (spec.kind === 'cross') {
    return (
      <>
        <path d={`M0 ${g / 2} H${g} M${g / 2} 0 V${g}`} fill="none" {...common} />
      </>
    );
  }
  if (spec.kind === 'zigzag') {
    const step = g / 2;
    return (
      <path
        d={`M0 ${g} L${step} ${g - step} L${step * 2} ${g} L${step * 3} ${g - step} L${step * 4} ${g}`}
        fill="none" {...common} />
    );
  }
  return <path d={`M0 ${g / 2} H${g}`} fill="none" {...common} />;
}

/** One `<marker>` per arrow type; `context-stroke` keeps the branch colour. */
function ArrowDefs({ types }: { types: string[] }) {
  return (
    <defs>
      {types.map((type) => {
        const shapes: Record<string, React.ReactNode> = {
          normal: (
            <path d="M0 -3 L6 0 L0 3" fill="none" stroke="context-stroke"
              strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          ),
          dot: <circle cx="3" cy="0" r="2.6" fill="context-stroke" />,
          triangle: <path d="M0 -3.4 L6 0 L0 3.4 Z" fill="context-stroke" />,
          spearhead: <path d="M0 -3.6 L7 0 L0 3.6 L3 0 Z" fill="context-stroke" />,
          square: <rect x="0" y="-2.6" width="5.2" height="5.2" fill="context-stroke" />,
          diamond: <path d="M0 0 L3.4 -3 L6.8 0 L3.4 3 Z" fill="context-stroke" />,
          herringbone: (
            <g stroke="context-stroke" strokeWidth="1.4" fill="none">
              <path d="M0 -3 L4 0 L0 3" /><path d="M3 -3 L7 0 L3 3" />
            </g>
          ),
          doublearrow: (
            <g fill="context-stroke">
              <path d="M0 -3 L4 0 L0 3 Z" /><path d="M4 -3 L8 0 L4 3 Z" />
            </g>
          ),
          ring: (
            <circle cx="3" cy="0" r="2.6" fill="none" stroke="context-stroke" strokeWidth="1.4" />
          ),
          eye: (
            <path d="M0 0 L3.4 -2.4 L6.8 0 L3.4 2.4 Z" fill="none"
              stroke="context-stroke" strokeWidth="1.4" strokeLinejoin="round" />
          ),
          squarering: (
            <rect x="0.7" y="-2.6" width="4.6" height="5.2" fill="none"
              stroke="context-stroke" strokeWidth="1.3" />
          ),
          knot: (
            <path d="M0 -3 L5 3 M0 3 L5 -3" fill="none" stroke="context-stroke"
              strokeWidth="1.4" strokeLinecap="round" />
          ),
          trianglering: (
            <path d="M0 -3.4 L6 0 L0 3.4 Z" fill="none" stroke="context-stroke"
              strokeWidth="1.3" strokeLinejoin="round" />
          ),
          antiTriangle: <path d="M0 0 L6 -3.4 L6 3.4 Z" fill="context-stroke" />,
          attached: <path d="M0 0 L5 -2.4 L5 2.4 Z" fill="context-stroke" />,
          hook: (
            <path d="M0 -3.4 Q5 -3.4 5 0 Q5 3.4 0 3.4" fill="none"
              stroke="context-stroke" strokeWidth="1.6" strokeLinecap="round" />
          ),
        };
        const shape = shapes[type];
        if (!shape) return null;
        return (
          <marker key={type} id={`arrow-${type}`} viewBox="-1 -5 9 10"
            refX="6" refY="0" markerWidth="9" markerHeight="10"
            markerUnits="userSpaceOnUse" orient="auto">
            {shape}
          </marker>
        );
      })}
    </defs>
  );
}

/** Unique per node so patterned fills can carry the topic colour. */
function hatchPattern(node: LaidOutNode): { id: string; el: React.ReactNode } | null {
  const hatch = fillHatch(node.style.fillPattern);
  if (!hatch || !node.shapeClosed) return null;
  const id = `hatch-${node.id.slice(0, 8)}`;
  return {
    id,
    el: (
      <pattern id={id} width={hatch.gap} height={hatch.gap} patternUnits="userSpaceOnUse"
        patternTransform={`rotate(${hatch.angle})`}>
        {/* White base: the strokes are the topic colour itself. */}
        <rect width={hatch.gap} height={hatch.gap} fill="#ffffff" />
        {hatchTile(hatch, node.style.fill)}
      </pattern>
    ),
  };
}

/** Heavy renderer: loaded as its own chunk, never part of the startup bundle. */
const MapCanvas = forwardRef<MapCanvasHandle, Props>(function MapCanvas(
  { layout, readOnly = false, selected, selectedIds, fitKey, onSelect, onSelectMany, onContextMenu,
    onAction, onLiveEdit, onScale, onViewChange, onOpenNote, onLabelClick,
    linkPick, onLinkTarget, selectedDecor, onDecorSelect, onDecorRename, onDecorRange,
    onMarkerClick, activeMarker, selectedImage, onImageSelect, onImageContextMenu }, ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const panStart = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const startEditRef = useRef<(node: LaidOutNode) => void>(() => {});
  /** Latest node list for the imperative `edit()` handle (avoids a stale closure). */
  const nodesRef = useRef(layout.nodes);
  nodesRef.current = layout.nodes;
  const imageCache = useRef<Record<string, string>>({});
  const [, forceImageRender] = useState(0);

  const [view, setView] = useState<View>({ scale: 1, tx: 0, ty: 0 });
  const [dragging, setDragging] = useState(false);
  /** Space is XMind's temporary pan modifier (Space + left drag pans). */
  const [spacePan, setSpacePan] = useState(false);
  const [drop, setDrop] = useState<DropPreview | null>(null);
  const dropRef = useRef<DropPreview | null>(null);
  /** Set once a topic drag actually moved, so the trailing click is ignored. */
  const suppressClick = useRef(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  /** Mirrors `draft` synchronously, so Enter/blur never read a stale render. */
  const draftRef = useRef('');
  /** Id of the session in flight; Enter + blur must close it only once. */
  const editIdRef = useRef<string | null>(null);
  const editActive = useRef(false);
  /** Marquee rectangle and its live hit set, both in stage coordinates. */
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [marqueeIds, setMarqueeIds] = useState<string[]>([]);
  /** Live preview while a 概要 / 外框 end handle is dragged. */
  const [rangePreview, setRangePreview] = useState<string[] | null>(null);
  const [bounds, setBounds] = useState({ w: 0, h: 0 });

  // Track the viewport so the overlay scrollbars can size themselves.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => setBounds({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Space is a hold-to-pan modifier, exactly like the shipped app. It must not
  // fire while the in-place title editor owns the keyboard.
  useEffect(() => {
    const typing = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      return Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'));
    };
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !typing(event)) {
        event.preventDefault();
        setSpacePan(true);
      }
    };
    const up = (event: KeyboardEvent) => { if (event.code === 'Space') setSpacePan(false); };
    const blur = () => setSpacePan(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);

  const fit = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    const width = element.clientWidth;
    const height = element.clientHeight;
    // XMind keeps a fresh map at 100% and only zooms out when content is larger.
    const ratio = Math.min(width / layout.width, height / layout.height);
    const scale = ratio >= 1 ? 1 : ratio * 0.96;
    setView({
      scale: Math.max(0.15, scale),
      tx: (width - layout.width * scale) / 2,
      ty: (height - layout.height * scale) / 2,
    });
  }, [layout.width, layout.height]);

  const zoomAt = useCallback((factor: number, clientX?: number, clientY?: number) => {
    setView((current) => {
      const element = containerRef.current;
      const cx = clientX ?? (element ? element.clientWidth / 2 : 0);
      const cy = clientY ?? (element ? element.clientHeight / 2 : 0);
      const next = Math.min(2.5, Math.max(0.15, current.scale * factor));
      const ratio = next / current.scale;
      return {
        scale: next,
        tx: cx - (cx - current.tx) * ratio,
        ty: cy - (cy - current.ty) * ratio,
      };
    });
  }, []);

  useImperativeHandle(ref, () => ({
    zoomIn: () => zoomAt(1.15),
    zoomOut: () => zoomAt(1 / 1.15),
    fit,
    reset: () => setView({ scale: 1, tx: 0, ty: 0 }),
    edit: (id: string) => {
      const node = nodesRef.current.find((entry) => entry.id === id);
      if (node) startEditRef.current(node);
    },
    // Zoom to an exact percentage, anchored on the viewport centre.
    setZoom: (scale: number) => setView((current) => {
      const element = containerRef.current;
      const cx = element ? element.clientWidth / 2 : 0;
      const cy = element ? element.clientHeight / 2 : 0;
      const ratio = scale / current.scale;
      return {
        scale,
        tx: cx - (cx - current.tx) * ratio,
        ty: cy - (cy - current.ty) * ratio,
      };
    }),
  }), [zoomAt, fit]);

  useEffect(() => { fit(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [fitKey]);

  useEffect(() => { onViewChange?.(view); }, [view, onViewChange]);

  // The status bar shows the live zoom percentage, exactly like XMind's.
  useEffect(() => { onScale?.(view.scale); }, [view.scale, onScale]);

  // Native listener: React's wheel handler is passive and cannot preventDefault.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        zoomAt(event.deltaY < 0 ? 1.08 : 1 / 1.08, event.clientX, event.clientY);
      } else {
        setView((current) => ({
          ...current,
          tx: current.tx - event.deltaX,
          ty: current.ty - event.deltaY,
        }));
      }
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // Resolve images only for nodes that are actually on the canvas.
  useEffect(() => {
    const ids = Array.from(new Set(
      layout.nodes.map((node) => node.image).filter((id): id is string => Boolean(id)),
    ));
    const missing = ids.filter((id) => !imageCache.current[id]);
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(
      missing.map(async (id) => [id, await api.resourceData(id).catch(() => null)] as const),
    ).then((pairs) => {
      if (cancelled) return;
      let changed = false;
      for (const [id, url] of pairs) {
        if (url) { imageCache.current[id] = url; changed = true; }
      }
      if (changed) forceImageRender((n) => n + 1);
    });
    return () => { cancelled = true; };
  }, [layout.nodes]);

  /* XMind re-measures the topic on every keystroke. The backend owns the
     layout, so each change is sent through `doc_edit_text` and the returned
     snapshot widens the box (and shifts its siblings) while the editor stays
     focused. One session = one undo step; Escape rolls the document back. */
  const startEdit = useCallback((node: LaidOutNode) => {
    if (readOnly) return;
    draftRef.current = node.title;
    editIdRef.current = node.id;
    editActive.current = true;
    setDraft(node.title);
    setEditing(node.id);
    void onLiveEdit('begin', node.id, null);
  }, [onLiveEdit, readOnly]);
  startEditRef.current = startEdit;

  const finishEdit = useCallback((node: LaidOutNode, mode: 'commit' | 'cancel') => {
    if (!editActive.current || editIdRef.current !== node.id) return;
    editActive.current = false;
    editIdRef.current = null;
    const title = draftRef.current.trim();
    setEditing(null);
    // An empty label was never valid in XMind; treat it as a cancel.
    const shouldCommit = mode === 'commit' && Boolean(title);
    void onLiveEdit(shouldCommit ? 'end' : 'cancel', node.id, shouldCommit ? title : null);
  }, [onLiveEdit]);

  /* Dragging a topic reparents it. XMind previews the move with a predictive
     connector from the prospective parent plus a ghost of the topic at its
     would-be slot; the top and bottom quarter of a topic mean "insert as a
     sibling before / after it" instead. */
  const beginNodeDrag = (event: ReactPointerEvent<HTMLDivElement>, node: LaidOutNode) => {
    if (readOnly || event.button !== 0 || node.depth === 0 || editing === node.id) return;
    // Ctrl / Shift + click is additive selection, not a drag: pointer capture
    // would retarget the click away from the node (same bug as the fold badge).
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const host = containerRef.current;
    if (!host) return;
    const box = host.getBoundingClientRect();
    const toStage = (clientX: number, clientY: number) => ({
      x: (clientX - box.left - view.tx) / view.scale,
      y: (clientY - box.top - view.ty) / view.scale,
    });
    const grab = toStage(event.clientX, event.clientY);
    const offsetX = grab.x - node.x;
    const offsetY = grab.y - node.y;
    const blocked = new Set(collectSubtree(layout.nodes, node.id));
    const originParent = node.parentId;
    let moved = false;

    const move = (native: PointerEvent) => {
      if (!moved) {
        if (Math.hypot(native.clientX - event.clientX, native.clientY - event.clientY) < 4) return;
        moved = true;
        suppressClick.current = true;
      }
      const point = toStage(native.clientX, native.clientY);
      const ghost = { x: point.x - offsetX, y: point.y - offsetY, w: node.width, h: node.height };
      const hit = hitTopic(layout.nodes, point, blocked);
      // Empty canvas means "reposition freely" (XMind turns the topic into a
      // floating one); hovering a topic means reparent / reorder as before.
      let mode: DropPreview['mode'] = hit ? 'child' : 'free';
      let index = 0;
      let target: string | null = null;
      const at = hit?.id ?? null;
      if (hit) {
        const ratio = (point.y - hit.y) / Math.max(1, hit.height);
        if (hit.parentId && ratio < 0.28) mode = 'before';
        else if (hit.parentId && ratio > 0.72) mode = 'after';
        if (mode === 'child') {
          target = hit.id;
          index = layout.nodes.filter((child) => child.parentId === hit.id).length;
        } else {
          // Dropping between siblings keeps the hovered topic's parent.
          target = hit.parentId;
          index = hit.childIndex + (mode === 'after' ? 1 : 0);
          // The move detaches first, so a later slot shifts down by one.
          if (originParent === hit.parentId && node.childIndex < index) index -= 1;
        }
      }
      const next: DropPreview = { id: node.id, ...ghost, target, at, mode, index, subtree: [...blocked] };
      dropRef.current = next;
      setDrop(next);
    };

    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', onKey, true);
      const preview = dropRef.current;
      dropRef.current = null;
      setDrop(null);
      if (!moved || !preview) return;
      if (preview.mode === 'free') {
        // Floating topics are positioned relative to the central topic, so
        // subtract its centre before sending the drop point to the backend.
        const centre = layout.nodes.find((item) => !item.parentId);
        const cx = centre ? centre.x + centre.width / 2 : layout.width / 2;
        const cy = centre ? centre.y + centre.height / 2 : layout.height / 2;
        void onAction('moveFree', {
          id: node.id,
          x: preview.x + preview.w / 2 - cx,
          y: preview.y + preview.h / 2 - cy,
        });
        return;
      }
      if (!preview.target) return;
      // Re-appending a topic that is already the last child is a no-op.
      const siblings = layout.nodes.filter((child) => child.parentId === originParent);
      const last = siblings.every((child) => child.id === node.id || child.childIndex < node.childIndex);
      const unchanged = preview.mode === 'child' && preview.target === originParent && last;
      if (!unchanged) {
        void onAction('move', { id: node.id, newParentId: preview.target, index: preview.index });
      }
    };

    const cancel = () => {
      dropRef.current = null;
      setDrop(null);
      finish();
    };

    const onKey = (native: KeyboardEvent) => {
      if (native.key === 'Escape') { native.stopPropagation(); cancel(); }
    };

    // Keep the move / up events coming even when the pointer leaves the window.
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not fatal */ }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', onKey, true);
  };

  const marqueeIdsRef = useRef<string[]>([]);

  /* XMind's `summary-resize-handle-start/end`: dragging a brace tip grows or
     shrinks the range one whole sibling at a time. The pointer only picks the
     nearest sibling, so the bottom-up half of a clockwise map still behaves. */
  const beginRangeDrag = (
    event: ReactPointerEvent<SVGGElement>, frame: Frame, end: 'start' | 'end',
  ) => {
    if (readOnly) return;
    event.preventDefault();
    event.stopPropagation();
    const host = containerRef.current;
    if (!host) return;
    const box = host.getBoundingClientRect();
    const toStage = (clientX: number, clientY: number) => ({
      x: (clientX - box.left - view.tx) / view.scale,
      y: (clientY - box.top - view.ty) / view.scale,
    });
    const vertical = isVerticalStructure(layout.structure);
    const anchorNode = layout.nodes.find((node) => node.id === frame.startId);
    const siblings = layout.nodes
      .filter((node) => !node.cell && node.parentId === frame.parentId
        && (!anchorNode || node.side === anchorNode.side))
      .sort((a, b) => a.childIndex - b.childIndex);
    const indexOf = (id: string) => siblings.findIndex((node) => node.id === id);
    const first = indexOf(frame.startId);
    const last = indexOf(frame.endId);
    if (first < 0 || last < 0) return;
    let lo = Math.min(first, last);
    let hi = Math.max(first, last);
    let range = siblings.slice(lo, hi + 1).map((node) => node.id);
    setRangePreview(range);
    const move = (native: PointerEvent) => {
      const point = toStage(native.clientX, native.clientY);
      let pick = -1;
      let best = Infinity;
      siblings.forEach((node, index) => {
        const distance = vertical
          ? Math.abs(node.x + node.width / 2 - point.x)
          : Math.abs(node.y + node.height / 2 - point.y);
        if (distance < best) { best = distance; pick = index; }
      });
      if (pick < 0) return;
      if (end === 'start') lo = Math.min(pick, hi);
      else hi = Math.max(pick, lo);
      range = siblings.slice(lo, hi + 1).map((node) => node.id);
      setRangePreview(range);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      setRangePreview(null);
      if (commit && range.length > 0) {
        onDecorRange(frame.kind, frame.id, range[0], range[range.length - 1]);
      }
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not fatal */ }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 只读模式 = Photoshop 的抓手工具：任意位置（含节点、标记、贴纸）左键
    // 拖拽都平移画布。不设置 pointer capture，抬起后 click 仍能落到原节点，
    // 这样仍然可以选中主题、点折叠按钮和跳转链接。
    if (readOnly) {
      if (event.button !== 0 && event.button !== 1) return;
      const startX = event.clientX;
      const startY = event.clientY;
      const startTx = view.tx;
      const startTy = view.ty;
      let moved = false;
      const move = (native: PointerEvent) => {
        if (!moved && Math.hypot(native.clientX - startX, native.clientY - startY) < 4) return;
        moved = true;
        setDragging(true);
        setView((current) => ({
          ...current,
          tx: startTx + native.clientX - startX,
          ty: startTy + native.clientY - startY,
        }));
      };
      const finish = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (moved) setDragging(false);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      return;
    }
    const target = event.target as Element;
    if (target.closest('.node')) return;
    // Panning uses pointer capture, which would retarget the following click
    // away from a 联系 / 外框 hit path (exactly like the fold badge bug).
    if (target.closest('.decor-hit')) return;
    // Clicking bare canvas clears a selected 联系 / 外框 / 概要.
    onDecorSelect(null);
    const host = containerRef.current;
    if (!host) return;
    const box = host.getBoundingClientRect();
    const toStage = (clientX: number, clientY: number) => ({
      x: (clientX - box.left - view.tx) / view.scale,
      y: (clientY - box.top - view.ty) / view.scale,
    });

    // Middle button / Alt+drag / Space+drag pans; a plain left drag on bare
    // canvas draws the blue multi-selection box instead.
    if (event.button === 1 || event.altKey || spacePan) {
      panStart.current = { x: event.clientX, y: event.clientY, tx: view.tx, ty: view.ty };
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0) return;

    const origin = toStage(event.clientX, event.clientY);
    const additive = event.ctrlKey || event.metaKey || event.shiftKey;
    const base = additive ? selectedIds : [];
    let moved = false;
    const move = (native: PointerEvent) => {
      if (!moved && Math.hypot(native.clientX - event.clientX, native.clientY - event.clientY) < 4) return;
      moved = true;
      const point = toStage(native.clientX, native.clientY);
      const x0 = Math.min(origin.x, point.x);
      const x1 = Math.max(origin.x, point.x);
      const y0 = Math.min(origin.y, point.y);
      const y1 = Math.max(origin.y, point.y);
      setMarquee({ x0, y0, x1, y1 });
      // The shipped outline hugs whole topic boxes, not just their labels.
      const hits = layout.nodes
        .filter((node) => !node.cell
          && node.x < x1 && node.x + node.width > x0
          && node.y < y1 && node.y + node.height > y0)
        .map((node) => node.id);
      marqueeIdsRef.current = [...new Set([...base, ...hits])];
      setMarqueeIds(marqueeIdsRef.current);
    };
    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', onKey, true);
      setMarquee(null);
      setMarqueeIds([]);
      if (!moved) { onSelect(null); return; }
      if (marqueeIdsRef.current.length) onSelectMany(marqueeIdsRef.current);
      else onSelect(null);
      marqueeIdsRef.current = [];
    };
    const onKey = (native: KeyboardEvent) => {
      if (native.key === 'Escape') { native.stopPropagation(); finish(); }
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not fatal */ }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', onKey, true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = panStart.current;
    if (!start) return;
    setView((current) => ({
      ...current,
      tx: start.tx + event.clientX - start.x,
      ty: start.ty + event.clientY - start.y,
    }));
  };

  const onPointerUp = () => { panStart.current = null; setDragging(false); };

  /** 编辑态阻止冒泡以免触发框选；只读态必须放行，抓手才能接收拖拽。 */
  const stopForEdit = (event: ReactPointerEvent<Element>) => {
    if (!readOnly) event.stopPropagation();
  };

  /* XMind treats the canvas as an infinite plane: both scrollbars are always
     present and always usable, at any zoom level. Model a virtual "world" that
     contains the map *and* the viewport, padded by SCROLL_OVER on every side.
     The padding guarantees a non-zero scroll range even when the content is
     much smaller than the viewport, which is what keeps the thumbs draggable
     at 10% / 20% zoom. */
  const contentW = layout.width * view.scale;
  const contentH = layout.height * view.scale;
  const ready = bounds.w > 0 && bounds.h > 0;
  // Pad each side of the map. When the viewport is wider than the map, widen
  // the padding so that even `reset()` (tx = 0, map flush left) stays inside
  // the navigable world and the thumb never has to jump.
  const padX = Math.max(SCROLL_OVER, bounds.w - contentW + SCROLL_OVER);
  const padY = Math.max(SCROLL_OVER, bounds.h - contentH + SCROLL_OVER);
  const worldW = contentW + padX * 2;
  const worldH = contentH + padY * 2;
  // Where the stage's top-left corner sits inside the virtual world (screen px).
  const offX = padX;
  const offY = padY;
  // Scrollable distance: at least 2 * SCROLL_OVER, whatever the zoom is.
  const rangeX = Math.max(1, worldW - bounds.w);
  const rangeY = Math.max(1, worldH - bounds.h);
  // Clamp the displayed offset so a free pan can't push the thumb off-track.
  const scrollX = clamp(offX - view.tx, 0, rangeX);
  const scrollY = clamp(offY - view.ty, 0, rangeY);
  const trackX = Math.max(1, bounds.w - SCROLL_SIZE);
  const trackY = Math.max(1, bounds.h - SCROLL_SIZE);
  const thumbW = Math.min(trackX, Math.max(28, bounds.w * (bounds.w / worldW)));
  const thumbH = Math.min(trackY, Math.max(28, bounds.h * (bounds.h / worldH)));
  const movableX = Math.max(1, trackX - thumbW);
  const movableY = Math.max(1, trackY - thumbH);
  const posX = scrollX / rangeX * movableX;
  const posY = scrollY / rangeY * movableY;

  /** Drag a thumb, or click a track to jump (the thumb centres on the pointer
   *  first, like a native scrollbar). Both gestures keep working at any zoom. */
  const beginScroll = (
    axis: 'x' | 'y', event: ReactPointerEvent<HTMLDivElement>, jump = false,
  ) => {
    event.stopPropagation();
    event.preventDefault();
    const host = containerRef.current;
    if (!host) return;
    const horizontal = axis === 'x';
    const box = host.getBoundingClientRect();
    const range = horizontal ? rangeX : rangeY;
    const movable = horizontal ? movableX : movableY;
    const thumb = horizontal ? thumbW : thumbH;
    const off = horizontal ? offX : offY;
    const start = horizontal ? event.clientX : event.clientY;
    const trackOrigin = horizontal ? box.left : box.top;
    const originScroll = jump
      ? clamp((start - trackOrigin - thumb / 2) / movable * range, 0, range)
      : (horizontal ? scrollX : scrollY);
    const apply = (next: number) => {
      const translate = off - next;
      setView((current) => (horizontal
        ? { ...current, tx: translate }
        : { ...current, ty: translate }));
    };
    if (jump) apply(originScroll);
    const move = (native: PointerEvent) => {
      const delta = (horizontal ? native.clientX : native.clientY) - start;
      apply(clamp(originScroll + delta * range / movable, 0, range));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Prediction chrome for the in-flight drag: the topic is drawn where it would
  // land, joined to the prospective parent by the same curve the layout uses;
  // between siblings it becomes an insertion bar instead.
  const dropTarget = drop?.target
    ? layout.nodes.find((node) => node.id === drop.target) ?? null
    : null;
  const dropAt = drop?.at
    ? layout.nodes.find((node) => node.id === drop.at) ?? null
    : null;
  const predicted = drop && dropTarget
    ? (() => {
      const dragged = layout.nodes.find((node) => node.id === drop.id);
      if (drop.mode === 'child') {
        const anchor = childAnchor(dropTarget, layout.structure, dragged?.side ?? 'right');
        const gap = 40;
        // A new child is appended after the target's last child, so the ghost
        // sits there; with no children it lands level with the parent.
        const existing = layout.nodes.filter((child) => child.parentId === dropTarget.id);
        if (anchor.axis === 'h') {
          const last = existing.reduce<LaidOutNode | null>(
            (best, child) => (!best || child.childIndex > best.childIndex ? child : best), null,
          );
          // Clockwise maps the left half bottom-up, so appended children do not
          // always grow downwards.
          const below = !last || last.y >= dropTarget.y;
          const level = last
            ? (below ? last.y + last.height + 6 + drop.h / 2 : last.y - 6 - drop.h / 2)
            : dropTarget.y + dropTarget.height / 2;
          const x = anchor.dir > 0 ? anchor.x + gap : anchor.x - gap - drop.w;
          const box = { x, y: level - drop.h / 2 };
          const end = { x: anchor.dir > 0 ? box.x : box.x + drop.w, y: level };
          return { box, curve: predictCurve(anchor, end), bar: null };
        }
        const rightmost = existing
          .slice()
          .sort((a, b) => (a.x - b.x) || (a.y - b.y))
          .at(-1);
        const level = rightmost
          ? rightmost.x + rightmost.width + 6 + drop.w / 2
          : dropTarget.x + dropTarget.width / 2;
        const y = anchor.dir > 0 ? anchor.y + gap : anchor.y - gap - drop.h;
        const box = { x: level - drop.w / 2, y };
        const end = { x: level, y: anchor.dir > 0 ? box.y : box.y + drop.h };
        return { box, curve: predictCurve(anchor, end), bar: null };
      }
      return {
        box: null,
        curve: null,
        bar: dropAt
          ? {
            left: dropAt.x,
            width: dropAt.width,
            top: drop.mode === 'before' ? dropAt.y - 5 : dropAt.y + dropAt.height + 3,
          }
          : null,
      };
    })()
    : { box: drop ? { x: drop.x, y: drop.y } : null, curve: null, bar: null };

  /* XMind paints selection as SVG, not as a CSS box-shadow: a translucent
     rubber band while dragging, plus a rounded blue outline around *every*
     selected topic (a single selection gets one too). Re-measured on 23.07
     against the *shape* box (not the text `foreignObject`): the outline is
     only 2px outside on each side, e.g. topic [1075,335,264,31] → outline
     [1073,333,268,35], central [591,391,170,67] → [589,389,174,71].
     Radius 5, stroke rgb(46,189,255) at 2px; band = 10% fill, 50% stroke. */
  const outlinedIds = marquee ? marqueeIds
    : selectedIds.length ? selectedIds : selected ? [selected] : [];
  const outlined = layout.nodes.filter((node) => !node.cell && outlinedIds.includes(node.id));

  return (
    <div
      ref={containerRef}
      className={`canvas${dragging ? ' panning' : ''}${linkPick ? ' link-pick' : ''}${spacePan ? ' space-pan' : ''}${readOnly ? ' read-only' : ''}`}
      style={{ background: layout.theme.bg }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onContextMenu={(event) => {
        event.preventDefault();
        const nodeEl = (event.target as HTMLElement).closest('.node');
        onContextMenu(event.clientX, event.clientY, nodeEl?.getAttribute('data-id') ?? null);
      }}
    >
      <div
        className="stage"
        style={{
          width: layout.width,
          height: layout.height,
          transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
        }}
      >
        <svg className="edges" width={layout.width} height={layout.height} aria-hidden="true">
          <ArrowDefs types={[...new Set(layout.edges.map((edge) => edge.arrow))].filter((a) => a && a !== 'none')} />
          {/* Braces / table rules: they belong under every topic. */}
          {(layout.decor ?? []).map((item, index) => (
            <path
              key={`decor-${index}`}
              d={item.path}
              fill="none"
              stroke={item.color}
              strokeWidth={item.width}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={dashArray(item.dash)}
            />
          ))}
          {layout.edges.map((edge) => (
            edge.tapered ? (
              <path key={edge.id} d={edge.path} fill={edge.color} stroke="none" />
            ) : (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                stroke={edge.color}
                strokeWidth={edge.width}
                strokeLinecap="round"
                strokeDasharray={dashArray(edge.dash)}
                markerEnd={edge.arrow && edge.arrow !== 'none' ? `url(#arrow-${edge.arrow})` : undefined}
              />
            )
          ))}
        </svg>

        {/* 联系 / 外框 / 概要: drawn beneath the topics, with a wide
            transparent hit path so they can still be selected and deleted. */}
        <svg className="decor-layer" width={layout.width} height={layout.height}>
          <defs>
            <marker id="decor-arrow" viewBox="0 0 10 10" refX="9" refY="5"
              markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill={layout.links[0]?.color ?? '#8A63D2'} />
            </marker>
          </defs>
          {(layout.frames ?? []).map((frame) => {
            const active = selectedDecor?.kind === frame.kind && selectedDecor.id === frame.id;
            const selection: DecorSelection = { kind: frame.kind, id: frame.id };
            return (
              <g key={frame.id} data-kind={frame.kind} data-id={frame.id}
                className={`decor-frame${active ? ' selected' : ''}`}>
                <path d={frame.path} fill="none" stroke={frame.color}
                  strokeWidth={active ? (frame.width ?? 1.8) + 1.5 : (frame.width ?? 1.8)}
                  strokeLinecap="round" strokeLinejoin="round"
                  strokeDasharray={frame.kind === 'summary' ? undefined : '6 4'} />
                {frame.title && (
                  <text className="decor-label" x={frame.labelX} y={frame.labelY} fill={frame.color}>
                    {frame.title}
                  </text>
                )}
                <path className="decor-hit" d={frame.path} fill="none" stroke="transparent" strokeWidth={14}
                  onClick={(event) => { event.stopPropagation(); onDecorSelect(selection); }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    if (frame.kind === 'boundary') onDecorRename(selection, frame.title);
                  }} />
              </g>
            );
          })}
          {/* Live preview of the sibling run the drag would snap to. */}
          {rangePreview && (() => {
            const picked = layout.nodes.filter((node) => rangePreview.includes(node.id));
            if (!picked.length) return null;
            const left = Math.min(...picked.map((node) => node.x)) - 8;
            const top = Math.min(...picked.map((node) => node.y)) - 8;
            const right = Math.max(...picked.map((node) => node.x + node.width)) + 8;
            const bottom = Math.max(...picked.map((node) => node.y + node.height)) + 8;
            return (
              <rect className="range-preview" x={left} y={top}
                width={right - left} height={bottom - top} rx={8} />
            );
          })()}
          {/* 概要 / 外框 范围手柄: shown for the selected frame, or when the
              概要 topic itself is the current selection (as in XMind). */}
          {(() => {
            const frame = (layout.frames ?? []).find((item) => (
              (selectedDecor?.id === item.id && selectedDecor.kind === item.kind)
              || (item.kind === 'summary' && selected === item.id)
            ));
            if (!frame) return null;
            const axis = isVerticalStructure(layout.structure) ? 'vertical' : 'horizontal';
            return (
              <>
                {([['start', frame.startX, frame.startY],
                  ['end', frame.endX, frame.endY]] as const).map(([which, x, y]) => (
                  <g key={which} data-handle={which} data-frame={frame.id}
                    className={`summary-handle ${which} ${axis}`}
                    transform={`translate(${x} ${y})`}
                    onPointerDown={(event) => beginRangeDrag(event, frame, which)}>
                    <circle r={10} fill="transparent" />
                    <circle r={4.5} fill="#fff" stroke={frame.color} strokeWidth={1.6} />
                  </g>
                ))}
              </>
            );
          })()}
          {(layout.links ?? []).map((link) => {
            const active = selectedDecor?.kind === 'relation' && selectedDecor.id === link.id;
            const selection: DecorSelection = { kind: 'relation', id: link.id };
            return (
              <g key={link.id} data-kind="relation" data-id={link.id}
                className={`decor-link${active ? ' selected' : ''}`}>
                <path d={link.path} fill="none" stroke={link.color}
                  strokeWidth={active ? 3 : (link.width ?? 1.8)} strokeLinecap="round"
                  strokeDasharray={link.dash ?? '6 4'}
                  markerEnd={link.arrow === false ? undefined : 'url(#decor-arrow)'} />
                {link.title && (
                  <text className="decor-label" x={link.labelX} y={link.labelY - 6}
                    textAnchor="middle" fill={link.color}>{link.title}</text>
                )}
                <path className="decor-hit" d={link.path} fill="none" stroke="transparent" strokeWidth={16}
                  onClick={(event) => { event.stopPropagation(); onDecorSelect(selection); }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    onDecorRename(selection, link.title);
                  }} />
              </g>
            );
          })}
        </svg>

        {layout.nodes.map((node) => {
          const style = node.style;
          const isSelected = selected === node.id;
          const imageUrl = node.image ? imageCache.current[node.image] : undefined;
          // An image topic is a card: artwork at its intrinsic size on top,
          // label underneath.  Only treat it as such when the backend managed
          // to measure the artwork; otherwise keep the legacy inline icon.
          const hasArtwork = Boolean(imageUrl && node.imageWidth > 0 && node.imageHeight > 0);
          const hasMarkers = node.markers.length > 0;
          const hatch = hatchPattern(node);
          const fill = style.fill === 'none' || style.fill === 'transparent'
            ? 'none'
            : hatch ? `url(#${hatch.id})` : style.fill;
          const inFlight = Boolean(drop && drop.subtree.includes(node.id));
          const isTarget = Boolean(drop && drop.target === node.id);
          const fold = node.hasChildren ? foldAnchor(node, layout) : null;
          const foldColor = layout.edges.find((edge) => edge.from === node.id)?.color
            ?? style.lineColor;
          return (
            <div
              key={node.id}
              data-id={node.id}
              className={`node${style.underline ? ' underline' : ''}${isSelected ? ' selected' : ''}${node.cell ? ' cell' : ''}`
                + `${hasArtwork ? ' has-image' : ''}`
                + `${hasMarkers ? ' has-markers' : ''}`
                + `${style.align === 'left' ? ' align-left' : ''}`
                + `${node.lines > 1 && !node.title.includes('\n') && style.align === 'left'
                    && !style.underline && node.textPad > 0 && !node.cell && !hasMarkers ? ' auto-wrap' : ''}`
                + `${inFlight ? ' drag-src' : ''}${drop && drop.id === node.id ? ' drag-origin' : ''}`
                + `${isTarget && drop?.mode === 'child' ? ' drop-target' : ''}`}
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                height: node.height,
                color: style.color,
                fontSize: style.fontSize,
                fontFamily: style.fontFamily ?? undefined,
                fontWeight: style.fontWeight,
                fontStyle: style.italic ? 'italic' : 'normal',
                textDecoration: style.strike ? 'line-through' : 'none',
                textTransform: (style.textCase as React.CSSProperties['textTransform']) || 'none',
                justifyContent: hasArtwork ? undefined : (hasMarkers || style.align === 'left' ? 'flex-start'
                  : style.align === 'right' ? 'flex-end' : 'center'),
                // A marker row is followed immediately by the label, which
                // starts at the same x as it would without markers (§48).
                textAlign: hasMarkers ? 'left' : (style.align as React.CSSProperties['textAlign']) || 'center',
                opacity: style.opacity,
                paddingLeft: hasMarkers ? node.markerPad : (node.pad || undefined),
                paddingRight: hasMarkers ? node.markerPad : (node.pad || undefined),
                // XMind splits the topic's horizontal padding evenly: the
                // label (and the in-place editor) are inset by `textPad` on
                // both sides instead of starting on the shape's left edge.
                // A marker row already spends that inset as real CSS padding,
                // so the label gets none on top of it.
                ['--text-pad' as string]: `${hasMarkers ? 0 : (node.textPad || 0)}px`,
                // Markers are drawn at the topic's own font size with a white
                // ring of a sixth of that, overlapping by 8px (§62).  All three
                // numbers come from the layout so screen and export agree.
                ['--marker-size' as string]: `${node.markerSize || 14}px`,
                ['--marker-ring' as string]: `${node.markerRing ?? (node.markerSize || 14) / 6}px`,
                ['--marker-step' as string]: `${node.markerStep ?? ((node.markerSize || 14) * 4) / 3}px`,
                // The 下划线 shapes underline with the branch hue (or the
                // theme's border colour); the label ink may be flipped for
                // contrast, so `currentColor` would be wrong here.
                ['--ul' as string]: style.underlineColor || style.lineColor,
                ['--ulw' as string]: `${style.underlineWidth || 1.5}px`,
              } as React.CSSProperties}
              onPointerDown={(event) => beginNodeDrag(event, node)}
              onClick={(event) => {
                if (suppressClick.current) { suppressClick.current = false; return; }
                if (linkPick) { onLinkTarget(node.id); return; }
                onSelect(node.id, event.ctrlKey || event.metaKey || event.shiftKey);
                onDecorSelect(null);
              }}
              onDoubleClick={() => { if (!linkPick) startEdit(node); }}
            >
              <svg className="node-shape" width={node.width} height={node.height} aria-hidden="true">
                {hatch ? <defs>{hatch.el}</defs> : null}
                <path
                  d={node.shapePath}
                  fill={fill}
                  stroke={style.stroke === 'none' || style.stroke === 'transparent' ? 'none' : style.stroke}
                  strokeWidth={style.strokeWidth}
                  strokeDasharray={dashArray(style.strokePattern)}
                  strokeLinejoin="round"
                />
              </svg>
              {imageUrl && (
                <img className={`node-image${selectedImage === node.id ? ' selected' : ''}`}
                  src={imageUrl} alt="" draggable={false}
                  style={hasArtwork
                    ? { width: node.imageWidth, height: node.imageHeight }
                    : undefined}
                  // The artwork is its own selectable object in XMind: a
                  // click must not select / drag the enclosing topic, and a
                  // right click must open the image menu rather than the
                  // topic menu (FINDINGS §48).
                  onPointerDown={stopForEdit}
                  onClick={(event) => {
                    event.stopPropagation();
                    onImageSelect(node.id);
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onImageSelect(node.id);
                    onImageContextMenu(event.clientX, event.clientY, node.id);
                  }} />
              )}
              {hasArtwork && selectedImage === node.id && (
                // Four corner handles, like the shipped renderer's
                // `topic-image-resize-handle-*`.  The artwork starts at the
                // card's 20px / 12px content inset.
                <>
                  {([
                    ['nw', 20, 12], ['ne', 20 + node.imageWidth, 12],
                    ['sw', 20, 12 + node.imageHeight],
                    ['se', 20 + node.imageWidth, 12 + node.imageHeight],
                  ] as const).map(([corner, hx, hy]) => (
                    <span key={corner} className={`image-handle ih-${corner}`}
                      style={{ left: hx - 4, top: hy - 4 }} />
                  ))}
                </>
              )}
              {/* XMind paints markers inside the topic box, in one horizontal row
                  to the left of the label.  The backend reserves markerWidth px
                  so the box grows without shrinking the label's wrap limit. */}
              {hasMarkers && (
                <div className="node-markers">
                  {node.markers.map((marker) => {
                    const icon = markerIcon(marker);
                    const active = activeMarker?.topicId === node.id && activeMarker.marker === marker;
                    return (
                      <span key={marker}
                        className={`marker-chip${active ? ' active' : ''}`}
                        title={`${markerLabel(marker)}（点击更换 / 删除）`}
                        data-marker-id={marker}
                        onPointerDown={stopForEdit}
                        onClick={(event) => {
                          event.stopPropagation();
                          // The shipped popover is anchored to the *whole*
                          // topic box (its `--uk-popover-toggle-width` equals
                          // the box width), not to the clicked icon (§48).
                          const box = (event.currentTarget.closest('.node') as HTMLElement | null)
                            ?.getBoundingClientRect();
                          onMarkerClick(node.id, marker, box
                            ? { x: box.left + box.width / 2, y: box.bottom + 16 }
                            : { x: event.clientX, y: event.clientY });
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}>
                        {icon
                          ? <img src={icon} alt="" draggable={false} />
                          : <span className="marker-chip-fallback"
                              style={{ background: markerColor(marker) }}>{markerGlyph(marker)}</span>}
                      </span>
                    );
                  })}
                </div>
              )}
              {node.note && (
                <button className="node-note" type="button" title={node.note}
                  aria-label="打开笔记"
                  onPointerDown={stopForEdit}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelect(node.id);
                    onOpenNote?.(node.id);
                  }}>
                  {/* The shipped renderer uses a small in-box "≡" info button
                      at the right edge of the topic, not a page-corner badge. */}
                  <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
                    <path d="M3.5 5.5h11M3.5 9h11M3.5 12.5h7" stroke="currentColor"
                      strokeWidth="1.6" strokeLinecap="round" opacity="0.8" />
                  </svg>
                </button>
              )}
              {editing === node.id ? (
                <textarea
                  className="node-title-input"
                  autoFocus
                  // Backend wrapping decides how many lines the box needs; a
                  // fixed-height table cell stays single-line.
                  rows={node.cell ? 1 : Math.max(1, node.lines)}
                  value={draft}
                  // XMind selects the whole label on entry, so typing replaces it.
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => {
                    const next = event.target.value;
                    draftRef.current = next;
                    setDraft(next);
                    // Every keystroke re-runs the backend layout engine.
                    void onLiveEdit('text', node.id, next);
                  }}
                  onBlur={() => finishEdit(node, 'commit')}
                  onKeyDown={(event) => {
                    // Enter commits; Shift+Enter inserts a real line break,
                    // which the backend also counts when wrapping.
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      finishEdit(node, 'commit');
                    }
                    if (event.key === 'Escape') finishEdit(node, 'cancel');
                    event.stopPropagation();
                  }}
                  onClick={(event) => event.stopPropagation()}
                  // Selecting a word inside the editor must not re-enter edit
                  // mode on the node (that would reset the draft).
                  onDoubleClick={(event) => event.stopPropagation()}
                />
              ) : (
                <span className="node-title">{node.title}</span>
              )}
              {node.href && <span className="link-dot" title={node.href}>↗</span>}
              {node.labels.length > 0 && (
                <div className="node-labels">
                  {node.labels.map((label, index) => {
                    // Chip boxes come from the backend so the canvas, the
                    // reserved layout space and the SVG export all agree.
                    const chip = node.labelChips?.[index];
                    if (!chip) return null;
                    return (
                      <button key={`${index}-${label}`} type="button" className="label-chip"
                        style={{ left: chip.x, top: chip.y, width: chip.width }}
                        title={`${label}`}
                        onPointerDown={stopForEdit}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelect(node.id);
                          const rect = event.currentTarget.getBoundingClientRect();
                          onLabelClick?.(node.id, index, {
                            left: rect.left, top: rect.top, bottom: rect.bottom,
                          });
                        }}>
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
              {node.hasChildren && fold && (
                <button
                  className={`fold-badge${node.folded ? ' folded' : ''}`}
                  // XMind keeps the disc hidden until the topic is hovered; the
                  // CSS also lets it stay visible while a branch is collapsed.
                  title={node.folded ? '展开' : '折叠'}
                  style={{
                    // Centre the 16px disc 12px out *along* the first branch —
                    // horizontally for a sideways branch, vertically for one
                    // that grows up or down — so the line looks like it starts
                    // inside the disc instead of beside it.
                    left: fold.x - node.x + (fold.axis === 'h' ? fold.dir * 12 : 0) - 8,
                    top: fold.y - node.y + (fold.axis === 'v' ? fold.dir * 12 : 0) - 8,
                    borderColor: foldColor,
                    color: foldColor,
                    background: layout.theme.bg,
                  }}
                  // The node starts a pointer-capturing drag on pointerdown;
                  // without this the browser retargets the following click to
                  // the node and the badge's onClick never fires.
                  onPointerDown={stopForEdit}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onAction('toggleFold', { id: node.id });
                  }}
                >
                  {node.folded ? node.hiddenCount : '−'}
                </button>
              )}
            </div>
          );
        })}

        {(marquee || outlined.length > 0) && (
          <svg className="selection-layer" width={layout.width} height={layout.height} aria-hidden="true">
            {marquee && (
              <rect className="marquee" x={marquee.x0} y={marquee.y0}
                width={marquee.x1 - marquee.x0} height={marquee.y1 - marquee.y0} />
            )}
            {outlined.map((node) => (
              <rect key={node.id} className="topic-outline" data-id={node.id}
                x={node.x - 2} y={node.y - 2}
                width={node.width + 4} height={node.height + 4} rx={5} />
            ))}
          </svg>
        )}

        {drop && (
          <>
            {predicted.curve && (
              <svg className="drop-layer" width={layout.width} height={layout.height} aria-hidden="true">
                <path className="drop-curve" d={predicted.curve} />
              </svg>
            )}
            {predicted.bar && (
              <div className="drop-bar"
                style={{ left: predicted.bar.left, top: predicted.bar.top, width: predicted.bar.width }} />
            )}
            {predicted.box && (
              <div className={`drag-ghost${drop.mode === 'free' ? ' free' : ''}`}
                style={{ left: predicted.box.x, top: predicted.box.y, width: drop.w, height: drop.h }} />
            )}
          </>
        )}
      </div>

      {ready && (
        <>
          <div className="scroll-x" data-axis="x"
            onPointerDown={(event) => beginScroll('x', event, true)}>
            <div className="scroll-thumb" data-thumb="x"
              style={{ width: thumbW, transform: `translateX(${posX}px)` }}
              onPointerDown={(event) => beginScroll('x', event)} />
          </div>
          <div className="scroll-y" data-axis="y"
            onPointerDown={(event) => beginScroll('y', event, true)}>
            <div className="scroll-thumb" data-thumb="y"
              style={{ height: thumbH, transform: `translateY(${posY}px)` }}
              onPointerDown={(event) => beginScroll('y', event)} />
          </div>
          <div className="scroll-corner" />
        </>
      )}

    </div>
  );
});

export default MapCanvas;
