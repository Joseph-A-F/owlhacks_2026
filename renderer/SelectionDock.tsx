import type { MouseEvent, PointerEvent, WheelEvent } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DEFAULT_BUBBLE_SIZE, useStore } from './store';
import type { FileSystemItem } from './types';

// Layout metrics for matching bubble frame sizes and label height on the board.
const IMAGE_FRAME_TOTAL = 29; // Content-box image frame: (2.5px border + 12px padding) * 2
const BUBBLE_LABEL_ALLOWANCE = 24;
const LOW_DETAIL_ZOOM_THRESHOLD = 0.3; // Labels are hidden below 30% zoom
const BOX_PADDING_PX = 10;
const SORT_GAP_X = 28;
const SORT_GAP_Y = 28;

// Available sort criteria exposed by the dock's stepped range slider (order matches slider index).
type SortModeId = 'name' | 'type' | 'size';

interface SortMode {
  id: SortModeId;
  label: string;
}

const SORT_MODES: SortMode[] = [
  { id: 'name', label: 'Name' },
  { id: 'type', label: 'Type' },
  { id: 'size', label: 'Size' },
];

// Ordering for the "Type" sort mode; unrecognized types (e.g. 'other'/'unknown') fall through to rank 4.
const TYPE_ORDER: Record<string, number> = {
  folder: 0,
  app: 1,
  image: 2,
  text: 3,
};

// Natural numeric, case-insensitive collator so names like "img2" sort before "img10".
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// --- Geometry & comparison helpers ---

// Returns a bubble card's full outer size in board-content pixels (accounting for image frame padding/border).
function getOuterDimensions(item: FileSystemItem): { outerWidth: number; outerHeight: number } {
  const extraFrame = item.type === 'image' ? IMAGE_FRAME_TOTAL : 0;
  return {
    outerWidth: (item.width || DEFAULT_BUBBLE_SIZE) + extraFrame,
    outerHeight: (item.height || DEFAULT_BUBBLE_SIZE) + extraFrame,
  };
}

// Comparator for the active sort mode, always falling back to natural name order for ties.
function compareItems(a: FileSystemItem, b: FileSystemItem, mode: SortModeId): number {
  if (mode === 'type') {
    const rankDiff = (TYPE_ORDER[a.type] ?? 4) - (TYPE_ORDER[b.type] ?? 4);
    if (rankDiff !== 0) return rankDiff;
  } else if (mode === 'size') {
    const areaA = (a.width || DEFAULT_BUBBLE_SIZE) * (a.height || DEFAULT_BUBBLE_SIZE);
    const areaB = (b.width || DEFAULT_BUBBLE_SIZE) * (b.height || DEFAULT_BUBBLE_SIZE);
    if (areaB !== areaA) return areaB - areaA;
  }
  return nameCollator.compare(a.name, b.name);
}

// Computes the combined bounding box of the given items in board-content coordinates.
function getContentBounds(items: FileSystemItem[], includeLabel: boolean) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    const left = item.x ?? 0;
    const top = item.y ?? 0;
    const { outerWidth, outerHeight } = getOuterDimensions(item);

    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
    maxX = Math.max(maxX, left + outerWidth);
    maxY = Math.max(maxY, top + outerHeight + (includeLabel ? BUBBLE_LABEL_ALLOWANCE : 0));
  }

  return { minX, minY, maxX, maxY };
}

// Guards global shortcuts from firing while typing, while still allowing them when the range slider has focus.
function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  if (target.tagName === 'INPUT') {
    return (target as HTMLInputElement).type !== 'range';
  }
  return false;
}

// --- Component ---

export default function SelectionDock() {
  // Store slices for selection state, viewport transforms, and batch position updates.
  const selectedPaths = useStore(state => state.selectedPaths);
  const currentItems = useStore(state => state.currentItems);
  const panX = useStore(state => state.panX);
  const panY = useStore(state => state.panY);
  const zoom = useStore(state => state.zoom);
  const updateItemsPositions = useStore(state => state.updateItemsPositions);

  // Active index into SORT_MODES controlled by the slider and clickable labels.
  const [sortIndex, setSortIndex] = useState(0);
  const currentSort = SORT_MODES[sortIndex] ?? SORT_MODES[0];

  // Resolve the currently selected FileSystemItem entries (empty when fewer than 2 are selected).
  const selectedItems = useMemo(() => {
    if (selectedPaths.length < 2) return [];
    const selectedSet = new Set(selectedPaths);
    return currentItems.filter(item => selectedSet.has(item.path));
  }, [selectedPaths, currentItems]);

  // Project the selection's content bounds into board-screen coordinates so the border stays crisp at any zoom.
  const selectionRect = useMemo(() => {
    if (selectedItems.length < 2) return null;
    const includeLabel = zoom >= LOW_DETAIL_ZOOM_THRESHOLD;
    const { minX, minY, maxX, maxY } = getContentBounds(selectedItems, includeLabel);

    return {
      left: minX * zoom + panX - BOX_PADDING_PX,
      top: minY * zoom + panY - BOX_PADDING_PX,
      width: (maxX - minX) * zoom + BOX_PADDING_PX * 2,
      height: (maxY - minY) * zoom + BOX_PADDING_PX * 2,
    };
  }, [selectedItems, panX, panY, zoom]);

  // Sorts the selected bubbles and packs them into rows anchored at the selection's top-left corner.
  const sortSelectedBubbles = useCallback(() => {
    const { selectedPaths: latestSelected, currentItems: latestItems } = useStore.getState();
    if (latestSelected.length < 2) return;

    const selectedSet = new Set(latestSelected);
    const items = latestItems.filter(item => selectedSet.has(item.path));
    if (items.length < 2) return;

    const mode = (SORT_MODES[sortIndex] ?? SORT_MODES[0]).id;
    const sorted = [...items].sort((a, b) => compareItems(a, b, mode));
    const { minX, minY, maxX } = getContentBounds(items, true);

    // Measure each bubble including label height so wrapped rows never overlap names.
    const measured = sorted.map(item => {
      const { outerWidth, outerHeight } = getOuterDimensions(item);
      return {
        item,
        outerWidth,
        outerHeight: outerHeight + BUBBLE_LABEL_ALLOWANCE,
      };
    });

    // Preserve the selection's current width when spread out, or expand to a compact grid if piled tightly.
    const maxOuterWidth = Math.max(...measured.map(entry => entry.outerWidth));
    const avgOuterWidth = measured.reduce((sum, entry) => sum + entry.outerWidth, 0) / measured.length;
    const minGridWidth = Math.ceil(Math.sqrt(measured.length)) * avgOuterWidth * 0.85;
    const targetWidth = Math.max(maxX - minX, maxOuterWidth, minGridWidth);

    // Pack items left-to-right into rows and commit all updated coordinates in one store update.
    const updates: Array<{ path: string; x: number; y: number }> = [];
    let cursorX = 0;
    let cursorY = 0;
    let rowHeight = 0;

    for (const entry of measured) {
      if (cursorX > 0 && cursorX + entry.outerWidth > targetWidth) {
        cursorX = 0;
        cursorY += rowHeight + SORT_GAP_Y;
        rowHeight = 0;
      }

      updates.push({
        path: entry.item.path,
        x: Math.round(minX + cursorX),
        y: Math.round(minY + cursorY),
      });

      cursorX += entry.outerWidth + SORT_GAP_X;
      rowHeight = Math.max(rowHeight, entry.outerHeight);
    }

    updateItemsPositions(updates);
  }, [sortIndex, updateItemsPositions]);

  // Bind the `S` key to sort while 2+ bubbles are selected (ignoring modified or text-input keystrokes).
  useEffect(() => {
    if (selectedItems.length < 2) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTextInputTarget(e.target)) return;
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        sortSelectedBubbles();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedItems.length, sortSelectedBubbles]);

  // Hide both the persistent bounding box and the dock when fewer than 2 bubbles are selected.
  if (selectedItems.length < 2 || !selectionRect) return null;

  // Keep dock interactions from bubbling into Board pan/zoom/selection handlers.
  const stopPropagation = (
    e: PointerEvent<HTMLDivElement> | WheelEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>
  ) => {
    e.stopPropagation();
  };

  return (
    <>
      {/* Persistent frame wrapping the selected bubbles (pointer-events: none in CSS). */}
      <div
        className="persistent-selection-box"
        style={{
          left: selectionRect.left,
          top: selectionRect.top,
          width: selectionRect.width,
          height: selectionRect.height,
        }}
      />
      {/* Hovering bottom toolbox containing the sort-mode slider and Sort action button. */}
      <div
        className="selection-dock"
        role="toolbar"
        aria-label="Selection toolbox"
        onPointerDown={stopPropagation}
        onWheel={stopPropagation}
        onClick={stopPropagation}
        onDoubleClick={stopPropagation}
      >
        {/* Stepped slider with clickable mode labels for choosing the sort criterion. */}
        <div className="dock-sort-control">
          <div className="dock-sort-labels">
            {SORT_MODES.map((mode, index) => (
              <button
                key={mode.id}
                type="button"
                className={`dock-sort-label ${index === sortIndex ? 'active' : ''}`}
                onClick={() => setSortIndex(index)}
              >
                {mode.label}
              </button>
            ))}
          </div>
          <input
            type="range"
            className="dock-sort-slider"
            min={0}
            max={SORT_MODES.length - 1}
            step={1}
            value={sortIndex}
            aria-label="Sort by"
            aria-valuetext={currentSort.label}
            onChange={(e) => setSortIndex(Number(e.target.value))}
          />
        </div>
        <div className="dock-divider" aria-hidden="true" />
        {/* Triggers sorting of the current selection (also bound to the S key). */}
        <button
          type="button"
          className="dock-button"
          onClick={sortSelectedBubbles}
          title={`Sort selected bubbles by ${currentSort.label} (S)`}
        >
          <span>Sort</span>
          <kbd className="dock-kbd">S</kbd>
        </button>
      </div>
    </>
  );
}
