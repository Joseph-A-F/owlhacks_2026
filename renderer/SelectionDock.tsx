import type { MouseEvent, PointerEvent, WheelEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clamp,
  DEFAULT_BUBBLE_SIZE,
  getImageDimensions,
  MAX_BUBBLE_SIZE,
  MIN_BUBBLE_SIZE,
  useStore,
} from './store';
import type { FileSystemItem } from './types';

// Layout metrics for matching bubble frame sizes and label height on the board.
const IMAGE_FRAME_TOTAL = 29; // Content-box image frame: (2.5px border + 12px padding) * 2
const BUBBLE_LABEL_ALLOWANCE = 24;
const LOW_DETAIL_ZOOM_THRESHOLD = 0.3; // Labels are hidden below 30% zoom
const BOX_PADDING_PX = 10;
const SORT_GAP_X = 28;
const SORT_GAP_Y = 28;
const PACK_GAP_X = 16;
const PACK_GAP_Y = 16;
const MAX_RESIZE_SIZE = 340;
const MIN_BOX_CONTENT_SIZE = MIN_BUBBLE_SIZE;

// Available sort criteria exposed by the dock's sort slider (order matches slider index).
type SortModeId = 'name' | 'type' | 'date' | 'size';

interface ModeOption<T extends string> {
  id: T;
  label: string;
}

const SORT_MODES: ModeOption<SortModeId>[] = [
  { id: 'name', label: 'Name' },
  { id: 'type', label: 'Type' },
  { id: 'date', label: 'Date' },
  { id: 'size', label: 'Size' },
];

// Available resize criteria exposed by the dock's resize slider (order matches slider index).
type ResizeModeId = 'size' | 'date' | 'reset';

const RESIZE_MODES: ModeOption<ResizeModeId>[] = [
  { id: 'size', label: 'Size' },
  { id: 'date', label: 'Date' },
  { id: 'reset', label: 'Reset' },
];

// Corner handle identifiers for resizing the persistent selection box.
type CornerId = 'nw' | 'ne' | 'sw' | 'se';
const CORNERS: CornerId[] = ['nw', 'ne', 'sw', 'se'];

// Persisted manual box geometry stored relative to an anchor item so group drags move the box in lockstep.
interface ManualBoxState {
  selectionKey: string;
  anchorPath: string;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

interface ContentBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface ItemTransformSnapshot {
  path: string;
  type: FileSystemItem['type'];
  aspectRatio?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  outerWidth: number;
  outerHeight: number;
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

type BoxInteractionMode = 'idle' | 'moving' | 'resizing';

// Natural numeric, case-insensitive collator so names like "img2" sort before "img10".
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// --- Geometry & comparison helpers ---

// Returns a bubble card's full outer size in board-content pixels (accounting for image frame padding/border).
function getOuterDimensions(item: Pick<FileSystemItem, 'type' | 'width' | 'height'>): {
  outerWidth: number;
  outerHeight: number;
} {
  const extraFrame = item.type === 'image' ? IMAGE_FRAME_TOTAL : 0;
  return {
    outerWidth: (item.width || DEFAULT_BUBBLE_SIZE) + extraFrame,
    outerHeight: (item.height || DEFAULT_BUBBLE_SIZE) + extraFrame,
  };
}

// Extracts the lowercase trailing file extension (e.g. ".png"); folders and extensionless names return "".
function getFileExtension(item: Pick<FileSystemItem, 'name' | 'type'>): string {
  if (item.type === 'folder') return '';
  const dotIndex = item.name.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === item.name.length - 1) return '';
  return item.name.slice(dotIndex).toLowerCase();
}

// Comparator for the active sort mode, always falling back to natural name order for ties.
function compareItems(
  a: FileSystemItem,
  b: FileSystemItem,
  mode: SortModeId,
  sizes: Map<string, number>
): number {
  if (mode === 'type') {
    const aIsFolder = a.type === 'folder';
    const bIsFolder = b.type === 'folder';
    // Keep folders grouped ahead of files (including extensionless files) before comparing extensions.
    if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1;
    const extDiff = nameCollator.compare(getFileExtension(a), getFileExtension(b));
    if (extDiff !== 0) return extDiff;
  } else if (mode === 'size') {
    const sizeA = sizes.get(a.path) ?? a.size ?? -1;
    const sizeB = sizes.get(b.path) ?? b.size ?? -1;
    if (sizeB !== sizeA) return sizeB - sizeA;
  } else if (mode === 'date') {
    // Newest first; items without a timestamp default to -1 and sink to the end.
    const dateA = a.modifiedMs ?? -1;
    const dateB = b.modifiedMs ?? -1;
    if (dateB !== dateA) return dateB - dateA;
  }
  return nameCollator.compare(a.name, b.name);
}

// Computes the combined bounding box of the given items in board-content coordinates.
function getContentBounds(items: FileSystemItem[], includeLabel: boolean): ContentBounds {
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

// Maps an item's target major side to final width/height, preserving image aspect ratios when known.
function computeTargetDimensions(
  item: Pick<FileSystemItem, 'type' | 'aspectRatio'>,
  majorSide: number
): { width: number; height: number } {
  const clampedMajor = clamp(majorSide, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE);
  if (item.type === 'image' && item.aspectRatio && Number.isFinite(item.aspectRatio) && item.aspectRatio > 0) {
    return getImageDimensions(item.aspectRatio, clampedMajor);
  }
  const size = Math.round(clampedMajor);
  return { width: size, height: size };
}

// Checks whether two rectangles strictly overlap in 2D space.
function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
}

// Packs items into left-to-right rows within targetWidth; extra rows naturally overflow below the box bottom.
function packIntoRows<T extends { path: string; width: number; height: number; outerWidth: number; outerHeight: number }>(
  entries: T[],
  originX: number,
  originY: number,
  targetWidth: number,
  gapX: number,
  gapY: number,
  labelAllowance: number
): Array<{ path: string; x: number; y: number; width: number; height: number }> {
  const updates: Array<{ path: string; x: number; y: number; width: number; height: number }> = [];
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (const entry of entries) {
    if (cursorX > 0 && cursorX + entry.outerWidth > targetWidth) {
      cursorX = 0;
      cursorY += rowHeight + gapY;
      rowHeight = 0;
    }

    updates.push({
      path: entry.path,
      x: Math.round(originX + cursorX),
      y: Math.round(originY + cursorY),
      width: entry.width,
      height: entry.height,
    });

    cursorX += entry.outerWidth + gapX;
    rowHeight = Math.max(rowHeight, entry.outerHeight + labelAllowance);
  }

  return updates;
}

// Guards global shortcuts from firing while typing, while still allowing them when a range slider has focus.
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
  // Store slices for selection state, viewport transforms, and batch position/size updates.
  const currentPath = useStore(state => state.currentPath);
  const selectedPaths = useStore(state => state.selectedPaths);
  const currentItems = useStore(state => state.currentItems);
  const panX = useStore(state => state.panX);
  const panY = useStore(state => state.panY);
  const zoom = useStore(state => state.zoom);
  const updateItemsPositions = useStore(state => state.updateItemsPositions);
  const updateItemsSizes = useStore(state => state.updateItemsSizes);
  const updateItemsTransforms = useStore(state => state.updateItemsTransforms);

  // Active indices into SORT_MODES and RESIZE_MODES controlled by their sliders and clickable labels.
  const [sortIndex, setSortIndex] = useState(0);
  const [resizeIndex, setResizeIndex] = useState(0);
  const [isMeasuring, setIsMeasuring] = useState(false);

  // Manual box geometry after the user resizes the selection box corners; resets when selection changes.
  const [manualBox, setManualBox] = useState<ManualBoxState | null>(null);
  const [interactionMode, setInteractionMode] = useState<BoxInteractionMode>('idle');

  const currentSort = SORT_MODES[sortIndex] ?? SORT_MODES[0];
  const currentResize = RESIZE_MODES[resizeIndex] ?? RESIZE_MODES[0];

  // Per-folder cache of lazily measured recursive folder byte sizes.
  const folderSizeCacheRef = useRef<Map<string, number>>(new Map());
  const isMeasuringRef = useRef(false);

  // Refs for active box drag / corner-resize pointer gestures and cleanup.
  const boxElRef = useRef<HTMLDivElement>(null);
  const activeCaptureRef = useRef<{ el: HTMLElement | null; pointerId: number | null }>({
    el: null,
    pointerId: null,
  });
  const removeInteractionListenersRef = useRef<(() => void) | null>(null);

  const detachInteractionListeners = useCallback(() => {
    if (removeInteractionListenersRef.current) {
      removeInteractionListenersRef.current();
      removeInteractionListenersRef.current = null;
    }
    const { el, pointerId } = activeCaptureRef.current;
    if (el && pointerId !== null) {
      try {
        if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
      } catch {
        // Capture may already have been released by the browser.
      }
    }
    activeCaptureRef.current = { el: null, pointerId: null };
    setInteractionMode('idle');
  }, []);

  // Clean up any active box move/resize listeners on unmount.
  useEffect(() => detachInteractionListeners, [detachInteractionListeners]);

  // Clear cached folder sizes and any manual box bounds when navigating to a different folder.
  useEffect(() => {
    folderSizeCacheRef.current.clear();
    setManualBox(null);
  }, [currentPath]);

  // Stable key identifying the current selection set.
  const selectionKey = useMemo(
    () => [...selectedPaths].sort().join('\0'),
    [selectedPaths]
  );

  // Resolves byte sizes for all items, lazily fetching uncached folder totals via IPC.
  const resolveItemSizes = useCallback(async (items: FileSystemItem[]): Promise<Map<string, number>> => {
    const sizes = new Map<string, number>();
    const missingFolders: string[] = [];

    for (const item of items) {
      if (item.type === 'folder') {
        const cached = folderSizeCacheRef.current.get(item.path);
        if (cached !== undefined) {
          sizes.set(item.path, cached);
        } else {
          missingFolders.push(item.path);
        }
      } else if (typeof item.size === 'number') {
        sizes.set(item.path, item.size);
      }
    }

    if (missingFolders.length > 0) {
      isMeasuringRef.current = true;
      setIsMeasuring(true);
      try {
        const fetched = (await window.api.getFolderSizes(missingFolders)) as Record<string, number>;
        for (const folderPath of missingFolders) {
          const value = typeof fetched?.[folderPath] === 'number' ? fetched[folderPath] : 0;
          folderSizeCacheRef.current.set(folderPath, value);
          sizes.set(folderPath, value);
        }
      } finally {
        isMeasuringRef.current = false;
        setIsMeasuring(false);
      }
    }

    return sizes;
  }, []);

  // Resolve the currently selected FileSystemItem entries (empty when fewer than 2 are selected).
  const selectedItems = useMemo(() => {
    if (selectedPaths.length < 2) return [];
    const selectedSet = new Set(selectedPaths);
    return currentItems.filter(item => selectedSet.has(item.path));
  }, [selectedPaths, currentItems]);

  // Active manual box only while it matches the current selection set.
  const activeManualBox = manualBox && manualBox.selectionKey === selectionKey ? manualBox : null;

  // Inner content-space bounds of the selection box (manual if resized, otherwise auto-fitted around items).
  const contentBounds = useMemo<ContentBounds | null>(() => {
    if (selectedItems.length < 2) return null;
    if (activeManualBox) {
      const anchor = selectedItems.find(item => item.path === activeManualBox.anchorPath);
      if (anchor) {
        const minX = (anchor.x ?? 0) + activeManualBox.offsetX;
        const minY = (anchor.y ?? 0) + activeManualBox.offsetY;
        return {
          minX,
          minY,
          maxX: minX + activeManualBox.width,
          maxY: minY + activeManualBox.height,
        };
      }
    }
    const includeLabel = zoom >= LOW_DETAIL_ZOOM_THRESHOLD;
    return getContentBounds(selectedItems, includeLabel);
  }, [selectedItems, activeManualBox, zoom]);

  // Project content bounds into board-screen coordinates so the border and handles stay crisp at any zoom.
  const selectionRect = useMemo(() => {
    if (!contentBounds) return null;
    return {
      left: contentBounds.minX * zoom + panX - BOX_PADDING_PX,
      top: contentBounds.minY * zoom + panY - BOX_PADDING_PX,
      width: (contentBounds.maxX - contentBounds.minX) * zoom + BOX_PADDING_PX * 2,
      height: (contentBounds.maxY - contentBounds.minY) * zoom + BOX_PADDING_PX * 2,
    };
  }, [contentBounds, panX, panY, zoom]);

  // Moves the selection box and all selected bubbles together when dragging the box background.
  const startMoveSelection = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.shiftKey) return;
    if (selectedItems.length < 2) return;

    e.preventDefault();
    e.stopPropagation();
    detachInteractionListeners();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const snapshots = selectedItems.map(item => ({
      path: item.path,
      x: item.x ?? 0,
      y: item.y ?? 0,
    }));

    const captureEl = boxElRef.current;
    activeCaptureRef.current = { el: captureEl, pointerId: e.pointerId };
    if (captureEl) {
      try {
        captureEl.setPointerCapture(e.pointerId);
      } catch {
        // Window listeners still drive and terminate the drag cleanly.
      }
    }
    setInteractionMode('moving');

    const finish = (restore: boolean) => {
      detachInteractionListeners();
      if (restore) updateItemsPositions(snapshots);
    };

    const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
      if (moveEvent.pointerId !== e.pointerId) return;
      if (moveEvent.pointerType === 'mouse' && (moveEvent.buttons & 1) === 0) {
        finish(false);
        return;
      }
      const currentZoom = useStore.getState().zoom;
      const dx = (moveEvent.clientX - startClientX) / currentZoom;
      const dy = (moveEvent.clientY - startClientY) / currentZoom;
      updateItemsPositions(
        snapshots.map(entry => ({
          path: entry.path,
          x: entry.x + dx,
          y: entry.y + dy,
        }))
      );
    };

    const handlePointerUp = (endEvent: globalThis.PointerEvent) => {
      if (endEvent.pointerId === e.pointerId) finish(false);
    };
    const handlePointerCancel = (endEvent: globalThis.PointerEvent) => {
      if (endEvent.pointerId === e.pointerId) finish(true);
    };
    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') finish(true);
    };
    const handleBlur = () => finish(false);
    const handleVisibilityChange = () => {
      if (document.hidden) finish(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('contextmenu', handleBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    removeInteractionListenersRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('contextmenu', handleBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [selectedItems, detachInteractionListeners, updateItemsPositions]);

  // Resizes the selection box from a corner handle, scaling/repositioning bubbles and wrapping overflow below.
  const startResizeSelection = useCallback((e: PointerEvent<HTMLDivElement>, corner: CornerId) => {
    if (e.button !== 0 || !contentBounds || selectedItems.length < 2) return;

    e.preventDefault();
    e.stopPropagation();
    detachInteractionListeners();

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startManualBox = activeManualBox;
    const startSelectionKey = selectionKey;
    const startBox = {
      minX: contentBounds.minX,
      minY: contentBounds.minY,
      maxX: contentBounds.maxX,
      maxY: contentBounds.maxY,
      width: Math.max(1, contentBounds.maxX - contentBounds.minX),
      height: Math.max(1, contentBounds.maxY - contentBounds.minY),
    };
    const includeLabel = useStore.getState().zoom >= LOW_DETAIL_ZOOM_THRESHOLD;
    const labelAllowance = includeLabel ? BUBBLE_LABEL_ALLOWANCE : 0;

    // Snapshot items in reading order (top-to-bottom, left-to-right) so overflow wrapping never jitters.
    const snapshots: ItemTransformSnapshot[] = selectedItems.map(item => {
      const { outerWidth, outerHeight } = getOuterDimensions(item);
      return {
        path: item.path,
        type: item.type,
        aspectRatio: item.aspectRatio,
        x: item.x ?? 0,
        y: item.y ?? 0,
        width: item.width || DEFAULT_BUBBLE_SIZE,
        height: item.height || DEFAULT_BUBBLE_SIZE,
        outerWidth,
        outerHeight,
      };
    });
    const orderedForPack = [...snapshots].sort((a, b) => {
      const yDiff = a.y - b.y;
      if (Math.abs(yDiff) > 24) return yDiff;
      return a.x - b.x;
    });
    const anchorPath = snapshots[0].path;

    // Record pairs that originally overlapped so we only treat newly created overlaps as overflow.
    const startRects: Rect[] = snapshots.map(item => ({
      left: item.x,
      top: item.y,
      right: item.x + item.outerWidth,
      bottom: item.y + item.outerHeight + labelAllowance,
    }));
    const initiallyOverlapping = new Set<string>();
    for (let i = 0; i < startRects.length; i++) {
      for (let j = i + 1; j < startRects.length; j++) {
        if (rectsOverlap(startRects[i], startRects[j])) {
          initiallyOverlapping.add(`${i}:${j}`);
        }
      }
    }

    const handleEl = e.currentTarget;
    activeCaptureRef.current = { el: handleEl, pointerId: e.pointerId };
    try {
      handleEl.setPointerCapture(e.pointerId);
    } catch {
      // Window listeners still drive and terminate the resize cleanly.
    }
    setInteractionMode('resizing');

    const finish = (restore: boolean) => {
      detachInteractionListeners();
      if (restore) {
        updateItemsTransforms(
          snapshots.map(entry => ({
            path: entry.path,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
          }))
        );
        setManualBox(startManualBox);
      }
    };

    const handlePointerMove = (moveEvent: globalThis.PointerEvent) => {
      if (moveEvent.pointerId !== e.pointerId) return;
      if (moveEvent.pointerType === 'mouse' && (moveEvent.buttons & 1) === 0) {
        finish(false);
        return;
      }

      const currentZoom = useStore.getState().zoom;
      const dx = (moveEvent.clientX - startClientX) / currentZoom;
      const dy = (moveEvent.clientY - startClientY) / currentZoom;

      // Compute the new box rect while keeping the opposite corner pinned.
      let newMinX = startBox.minX;
      let newMinY = startBox.minY;
      let newWidth = startBox.width;
      let newHeight = startBox.height;

      if (corner === 'se' || corner === 'ne') {
        newWidth = Math.max(MIN_BOX_CONTENT_SIZE, startBox.width + dx);
      } else {
        newWidth = Math.max(MIN_BOX_CONTENT_SIZE, startBox.width - dx);
        newMinX = startBox.maxX - newWidth;
      }

      if (corner === 'se' || corner === 'sw') {
        newHeight = Math.max(MIN_BOX_CONTENT_SIZE, startBox.height + dy);
      } else {
        newHeight = Math.max(MIN_BOX_CONTENT_SIZE, startBox.height - dy);
        newMinY = startBox.maxY - newHeight;
      }

      const scaleX = newWidth / startBox.width;
      const scaleY = newHeight / startBox.height;
      const uniformScale = Math.min(scaleX, scaleY);

      // Compute scaled bubble sizes and proportional positions inside the new box.
      const scaled = snapshots.map(entry => {
        const startMajor = Math.max(entry.width, entry.height);
        const targetMajor = clamp(startMajor * uniformScale, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE);
        const dims = computeTargetDimensions(entry, targetMajor);
        const extraFrame = entry.type === 'image' ? IMAGE_FRAME_TOTAL : 0;
        const outerWidth = dims.width + extraFrame;
        const outerHeight = dims.height + extraFrame;
        const relX = (entry.x - startBox.minX) / startBox.width;
        const relY = (entry.y - startBox.minY) / startBox.height;
        const x = newMinX + relX * newWidth;
        const y = newMinY + relY * newHeight;
        return {
          path: entry.path,
          x,
          y,
          width: dims.width,
          height: dims.height,
          outerWidth,
          outerHeight,
        };
      });

      // Check whether the proportionally scaled bubbles fit inside the box without new overlaps.
      let overflows = false;
      const scaledRects: Rect[] = scaled.map(entry => ({
        left: entry.x,
        top: entry.y,
        right: entry.x + entry.outerWidth,
        bottom: entry.y + entry.outerHeight + labelAllowance,
      }));
      for (let i = 0; i < scaledRects.length && !overflows; i++) {
        const r = scaledRects[i];
        if (r.right > newMinX + newWidth + 1 || r.bottom > newMinY + newHeight + 1) {
          overflows = true;
          break;
        }
        for (let j = i + 1; j < scaledRects.length; j++) {
          if (!initiallyOverlapping.has(`${i}:${j}`) && rectsOverlap(r, scaledRects[j])) {
            overflows = true;
            break;
          }
        }
      }

      // Pack into wrapped rows when the box lacks space; extra rows spill naturally below the bottom edge.
      const scaledByPath = new Map(scaled.map(entry => [entry.path, entry]));
      const updates = overflows
        ? packIntoRows(
            orderedForPack.map(item => scaledByPath.get(item.path)!),
            newMinX,
            newMinY,
            newWidth,
            PACK_GAP_X,
            PACK_GAP_Y,
            labelAllowance
          )
        : scaled.map(entry => ({
            path: entry.path,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
          }));

      const anchorUpdate = updates.find(entry => entry.path === anchorPath) ?? updates[0];
      updateItemsTransforms(updates);
      setManualBox({
        selectionKey: startSelectionKey,
        anchorPath: anchorUpdate.path,
        offsetX: newMinX - anchorUpdate.x,
        offsetY: newMinY - anchorUpdate.y,
        width: newWidth,
        height: newHeight,
      });
    };

    const handlePointerUp = (endEvent: globalThis.PointerEvent) => {
      if (endEvent.pointerId === e.pointerId) finish(false);
    };
    const handlePointerCancel = (endEvent: globalThis.PointerEvent) => {
      if (endEvent.pointerId === e.pointerId) finish(true);
    };
    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') finish(true);
    };
    const handleBlur = () => finish(false);
    const handleVisibilityChange = () => {
      if (document.hidden) finish(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('contextmenu', handleBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    removeInteractionListenersRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('contextmenu', handleBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    contentBounds,
    selectedItems,
    activeManualBox,
    selectionKey,
    detachInteractionListeners,
    updateItemsTransforms,
  ]);

  // Sorts the selected bubbles and packs them into rows anchored at the selection's top-left corner.
  const sortSelectedBubbles = useCallback(async () => {
    if (isMeasuringRef.current) return;
    const {
      currentPath: startedPath,
      selectedPaths: latestSelected,
      currentItems: latestItems,
    } = useStore.getState();
    if (latestSelected.length < 2) return;

    const selectedSet = new Set(latestSelected);
    const items = latestItems.filter(item => selectedSet.has(item.path));
    if (items.length < 2) return;

    const mode = (SORT_MODES[sortIndex] ?? SORT_MODES[0]).id;
    const sizes = mode === 'size' ? await resolveItemSizes(items) : new Map<string, number>();

    // Abort if the user switched folders while folder sizes were being measured.
    if (useStore.getState().currentPath !== startedPath) return;

    const sorted = [...items].sort((a, b) => compareItems(a, b, mode, sizes));
    const currentKey = [...latestSelected].sort().join('\0');
    const matchingManualBox = manualBox && manualBox.selectionKey === currentKey ? manualBox : null;
    const anchorItem = matchingManualBox
      ? items.find(item => item.path === matchingManualBox.anchorPath)
      : undefined;
    const { minX, minY, maxX } =
      matchingManualBox && anchorItem
        ? {
            minX: (anchorItem.x ?? 0) + matchingManualBox.offsetX,
            minY: (anchorItem.y ?? 0) + matchingManualBox.offsetY,
            maxX: (anchorItem.x ?? 0) + matchingManualBox.offsetX + matchingManualBox.width,
          }
        : getContentBounds(items, true);

    const measured = sorted.map(item => {
      const { outerWidth, outerHeight } = getOuterDimensions(item);
      return {
        path: item.path,
        width: item.width || DEFAULT_BUBBLE_SIZE,
        height: item.height || DEFAULT_BUBBLE_SIZE,
        outerWidth,
        outerHeight,
      };
    });

    // Respect the manual box width when resized; otherwise preserve selection width or expand if piled tightly.
    const targetWidth = matchingManualBox
      ? matchingManualBox.width
      : Math.max(
          maxX - minX,
          Math.max(...measured.map(entry => entry.outerWidth)),
          Math.ceil(Math.sqrt(measured.length)) *
            (measured.reduce((sum, entry) => sum + entry.outerWidth, 0) / measured.length) *
            0.85
        );

    const packed = packIntoRows(
      measured,
      minX,
      minY,
      targetWidth,
      SORT_GAP_X,
      SORT_GAP_Y,
      BUBBLE_LABEL_ALLOWANCE
    );
    updateItemsPositions(packed.map(({ path, x, y }) => ({ path, x, y })));

    // Keep the manual box pinned in place relative to the newly positioned anchor item.
    if (matchingManualBox) {
      const nextAnchor = packed.find(entry => entry.path === matchingManualBox.anchorPath) ?? packed[0];
      setManualBox({
        ...matchingManualBox,
        anchorPath: nextAnchor.path,
        offsetX: minX - nextAnchor.x,
        offsetY: minY - nextAnchor.y,
      });
    }
  }, [sortIndex, manualBox, resolveItemSizes, updateItemsPositions]);

  // Resizes selected bubbles relative to the group based on the active resize mode.
  const resizeSelectedBubbles = useCallback(async () => {
    if (isMeasuringRef.current) return;
    const {
      currentPath: startedPath,
      selectedPaths: latestSelected,
      currentItems: latestItems,
    } = useStore.getState();
    if (latestSelected.length < 2) return;

    const selectedSet = new Set(latestSelected);
    const items = latestItems.filter(item => selectedSet.has(item.path));
    if (items.length < 2) return;

    const mode = (RESIZE_MODES[resizeIndex] ?? RESIZE_MODES[0]).id;

    // Reset mode restores every selected bubble to the default major side.
    if (mode === 'reset') {
      setManualBox(null);
      updateItemsSizes(
        items.map(item => ({ path: item.path, ...computeTargetDimensions(item, DEFAULT_BUBBLE_SIZE) }))
      );
      return;
    }

    // Use log scale for byte sizes so huge ranges (KB vs MB) stay readable; linear scale for timestamps.
    let rawValues: number[];
    if (mode === 'size') {
      const sizes = await resolveItemSizes(items);
      if (useStore.getState().currentPath !== startedPath) return;
      rawValues = items.map(item => Math.log1p(Math.max(0, sizes.get(item.path) ?? item.size ?? 0)));
    } else {
      rawValues = items.map(item => item.modifiedMs ?? 0);
    }

    const minVal = Math.min(...rawValues);
    const maxVal = Math.max(...rawValues);
    const range = maxVal - minVal;

    const updates = items.map((item, index) => {
      const majorSide = range === 0
        ? DEFAULT_BUBBLE_SIZE
        : MIN_BUBBLE_SIZE + ((rawValues[index] - minVal) / range) * (MAX_RESIZE_SIZE - MIN_BUBBLE_SIZE);
      return {
        path: item.path,
        ...computeTargetDimensions(item, majorSide),
      };
    });

    setManualBox(null);
    updateItemsSizes(updates);
  }, [resizeIndex, resolveItemSizes, updateItemsSizes]);

  // Bind `S` (sort) and `R` (resize) while 2+ bubbles are selected, ignoring modified or text-input keystrokes.
  useEffect(() => {
    if (selectedItems.length < 2) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTextInputTarget(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === 's') {
        e.preventDefault();
        void sortSelectedBubbles();
      } else if (key === 'r') {
        e.preventDefault();
        void resizeSelectedBubbles();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedItems.length, sortSelectedBubbles, resizeSelectedBubbles]);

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
      {/* Draggable selection box behind #board-content so bubbles inside stay interactive and overflow stays crisp. */}
      <div
        ref={boxElRef}
        className={`persistent-selection-box ${interactionMode === 'moving' ? 'is-moving' : ''}`}
        style={{
          left: selectionRect.left,
          top: selectionRect.top,
          width: selectionRect.width,
          height: selectionRect.height,
        }}
        onPointerDown={startMoveSelection}
      />
      {/* Corner resize handles rendered above #board-content so corners remain easy to grab. */}
      <div
        className="persistent-selection-handles"
        style={{
          left: selectionRect.left,
          top: selectionRect.top,
          width: selectionRect.width,
          height: selectionRect.height,
        }}
      >
        {CORNERS.map(corner => (
          <div
            key={corner}
            className={`selection-corner corner-${corner}`}
            onPointerDown={(e) => startResizeSelection(e, corner)}
          />
        ))}
      </div>
      {/* Hovering bottom toolbox containing sort and resize sliders with their action buttons. */}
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
        <div className="dock-control">
          <div className="dock-mode-labels">
            {SORT_MODES.map((mode, index) => (
              <button
                key={mode.id}
                type="button"
                className={`dock-mode-label ${index === sortIndex ? 'active' : ''}`}
                onClick={() => setSortIndex(index)}
              >
                {mode.label}
              </button>
            ))}
          </div>
          <input
            type="range"
            className="dock-slider"
            min={0}
            max={SORT_MODES.length - 1}
            step={1}
            value={sortIndex}
            aria-label="Sort by"
            aria-valuetext={currentSort.label}
            onChange={(e) => setSortIndex(Number(e.target.value))}
          />
        </div>
        {/* Triggers sorting of the current selection (also bound to the S key). */}
        <button
          type="button"
          className="dock-button"
          disabled={isMeasuring}
          onClick={() => void sortSelectedBubbles()}
          title={`Sort selected bubbles by ${currentSort.label} (S)`}
        >
          <span>Sort</span>
          <kbd className="dock-kbd">S</kbd>
        </button>

        <div className="dock-divider" aria-hidden="true" />

        {/* Stepped slider with clickable mode labels for choosing the resize criterion. */}
        <div className="dock-control">
          <div className="dock-mode-labels">
            {RESIZE_MODES.map((mode, index) => (
              <button
                key={mode.id}
                type="button"
                className={`dock-mode-label ${index === resizeIndex ? 'active' : ''}`}
                onClick={() => setResizeIndex(index)}
              >
                {mode.label}
              </button>
            ))}
          </div>
          <input
            type="range"
            className="dock-slider"
            min={0}
            max={RESIZE_MODES.length - 1}
            step={1}
            value={resizeIndex}
            aria-label="Resize by"
            aria-valuetext={currentResize.label}
            onChange={(e) => setResizeIndex(Number(e.target.value))}
          />
        </div>
        {/* Triggers resizing of the current selection (also bound to the R key). */}
        <button
          type="button"
          className="dock-button"
          disabled={isMeasuring}
          onClick={() => void resizeSelectedBubbles()}
          title={`Resize selected bubbles by ${currentResize.label} (R)`}
        >
          <span>Resize</span>
          <kbd className="dock-kbd">R</kbd>
        </button>
      </div>
    </>
  );
}
