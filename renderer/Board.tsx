import type { DragEvent, PointerEvent } from 'react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Bubble from './Bubble';
import SelectionDock from './SelectionDock';
import { clamp, DEFAULT_BUBBLE_SIZE, getImageDimensions, useStore } from './store';
import type { FileSystemItem } from './types';

const IMAGE_FRAME_TOTAL = 29;
const BUBBLE_LABEL_ALLOWANCE = 24;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const MAX_FOCUS_ZOOM = 8;
const FOCUS_DURATION_MS = 350;
const BOX_SELECT_THRESHOLD_PX = 3;

interface ItemBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface SelectionBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function boundsOverlap(a: ItemBounds, b: ItemBounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function pathArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getItemBoundsInContent(
  item: FileSystemItem,
  cardEl: HTMLElement | undefined,
  content: HTMLElement | null,
  includeLabel: boolean
): ItemBounds {
  if (content && cardEl) {
    const cardBounds = getElementBoundsInContent(cardEl, content);
    return {
      minX: cardBounds.minX,
      minY: cardBounds.minY,
      maxX: cardBounds.maxX,
      maxY: cardBounds.maxY + (includeLabel ? BUBBLE_LABEL_ALLOWANCE : 0),
    };
  }

  const left = item.x ?? 0;
  const top = item.y ?? 0;
  const width = item.width || DEFAULT_BUBBLE_SIZE;
  const height = item.height || DEFAULT_BUBBLE_SIZE;
  const extraBorder = item.type === 'image' ? IMAGE_FRAME_TOTAL : 0;

  return {
    minX: left,
    minY: top,
    maxX: left + width + extraBorder,
    maxY: top + height + extraBorder + (includeLabel ? BUBBLE_LABEL_ALLOWANCE : 0),
  };
}

function getElementBoundsInContent(el: HTMLElement, content: HTMLElement): ItemBounds {
  let left = 0;
  let top = 0;
  let node: HTMLElement | null = el;

  while (node && node !== content) {
    left += node.offsetLeft;
    top += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    if (parent && parent !== content) {
      left += parent.clientLeft;
      top += parent.clientTop;
    }
    node = parent;
  }

  return {
    minX: left,
    minY: top,
    maxX: left + el.offsetWidth,
    maxY: top + el.offsetHeight,
  };
}

function getItemsBoundsFromDom(
  items: FileSystemItem[],
  content: HTMLElement | null,
  includeLabel: boolean
): ItemBounds | null {
  if (items.length === 0) return null;

  const bubbleByPath = new Map<string, HTMLElement>();
  if (content) {
    content.querySelectorAll<HTMLElement>('[data-bubble-path]').forEach(el => {
      const bubblePath = el.dataset.bubblePath;
      if (bubblePath) bubbleByPath.set(bubblePath, el);
    });
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    const bubbleEl = bubbleByPath.get(item.path);
    const cardEl = bubbleEl?.querySelector<HTMLElement>('.card') ?? undefined;
    const itemBounds = getItemBoundsInContent(item, cardEl, content, includeLabel);

    minX = Math.min(minX, itemBounds.minX);
    minY = Math.min(minY, itemBounds.minY);
    maxX = Math.max(maxX, itemBounds.maxX);
    maxY = Math.max(maxY, itemBounds.maxY);
  }

  return { minX, minY, maxX, maxY };
}

function getItemsBounds(items: FileSystemItem[]): ItemBounds | null {
  if (items.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    const left = item.x ?? 0;
    const top = item.y ?? 0;
    const width = item.width || DEFAULT_BUBBLE_SIZE;
    const height = item.height || DEFAULT_BUBBLE_SIZE;
    const extraBorder = item.type === 'image' ? IMAGE_FRAME_TOTAL : 0;

    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
    maxX = Math.max(maxX, left + width + extraBorder);
    maxY = Math.max(maxY, top + height + extraBorder + BUBBLE_LABEL_ALLOWANCE);
  }

  return { minX, minY, maxX, maxY };
}

export default function Board() {
  const currentItems = useStore(state => state.currentItems);
  const currentFolderPath = useStore(state => state.currentPath);
  const hasActiveFolder = currentFolderPath !== null;
  const panX = useStore(state => state.panX);
  const panY = useStore(state => state.panY);
  const zoom = useStore(state => state.zoom);
  const resetLayoutTrigger = useStore(state => state.resetLayoutTrigger);
  const focusRequest = useStore(state => state.focusRequest);
  const setPan = useStore(state => state.setPan);
  const setZoom = useStore(state => state.setZoom);
  const setSettledZoom = useStore(state => state.setSettledZoom);
  const setSelectedPaths = useStore(state => state.setSelectedPaths);
  const clearSelection = useStore(state => state.clearSelection);
  const clearFocusRequest = useStore(state => state.clearFocusRequest);
  const openFolder = useStore(state => state.openFolder);
  const refreshCurrentFolder = useStore(state => state.refreshCurrentFolder);

  const boardRef = useRef<HTMLElement>(null);
  const lastFolderPathRef = useRef<string | null>(null);
  const lastResetTriggerRef = useRef(resetLayoutTrigger);
  const focusTimeoutRef = useRef<number | null>(null);

  const [isFocusing, setIsFocusing] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [ripple, setRipple] = useState<{ x: number, y: number } | null>(null);
  const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
  const panStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    buttonMask: number;
    offsetX: number;
    offsetY: number;
  }>({ active: false, pointerId: null, buttonMask: 0, offsetX: 0, offsetY: 0 });
  const removePanListenersRef = useRef<(() => void) | null>(null);
  const boxSelectStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    didDrag: boolean;
    baseSelection: string[];
    itemBounds: Array<{ path: string; bounds: ItemBounds }>;
    lastSelection: string[];
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    didDrag: false,
    baseSelection: [],
    itemBounds: [],
    lastSelection: [],
  });
  const removeBoxSelectListenersRef = useRef<(() => void) | null>(null);

  const releaseBoardCapture = useCallback((pointerId: number | null) => {
    const board = boardRef.current;
    if (!board || pointerId === null) return;
    try {
      if (board.hasPointerCapture(pointerId)) {
        board.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture may already have been released by the browser.
    }
  }, []);

  const detachPanListeners = useCallback(() => {
    if (removePanListenersRef.current) {
      removePanListenersRef.current();
      removePanListenersRef.current = null;
    }
  }, []);

  const detachBoxSelectListeners = useCallback(() => {
    if (removeBoxSelectListenersRef.current) {
      removeBoxSelectListenersRef.current();
      removeBoxSelectListenersRef.current = null;
    }
  }, []);

  const finishPanning = useCallback((pointerId?: number) => {
    const current = panStateRef.current;
    if (!current.active) return;
    if (pointerId !== undefined && current.pointerId !== null && pointerId !== current.pointerId) {
      return;
    }
    const activePointerId = current.pointerId;
    current.active = false;
    current.pointerId = null;
    current.buttonMask = 0;
    detachPanListeners();
    releaseBoardCapture(activePointerId);
  }, [detachPanListeners, releaseBoardCapture]);

  const finishBoxSelect = useCallback((options?: { pointerId?: number; restoreSelection?: boolean }) => {
    const current = boxSelectStateRef.current;
    if (!current.active) return;
    if (options?.pointerId !== undefined && current.pointerId !== null && options.pointerId !== current.pointerId) {
      return;
    }
    const activePointerId = current.pointerId;
    const baseSelection = current.baseSelection;
    const didDrag = current.didDrag;
    current.active = false;
    current.pointerId = null;
    current.didDrag = false;
    current.baseSelection = [];
    current.itemBounds = [];
    current.lastSelection = [];
    detachBoxSelectListeners();
    releaseBoardCapture(activePointerId);
    setSelectionBox(null);
    if (options?.restoreSelection && didDrag) {
      setSelectedPaths(baseSelection);
    }
  }, [detachBoxSelectListeners, releaseBoardCapture, setSelectedPaths]);

  // Clean up active pan/box-select listeners, pointer capture, and state on unmount.
  useEffect(() => {
    return () => {
      detachPanListeners();
      releaseBoardCapture(panStateRef.current.pointerId);
      panStateRef.current.active = false;
      panStateRef.current.pointerId = null;
      panStateRef.current.buttonMask = 0;

      detachBoxSelectListeners();
      releaseBoardCapture(boxSelectStateRef.current.pointerId);
      boxSelectStateRef.current.active = false;
      boxSelectStateRef.current.pointerId = null;
      boxSelectStateRef.current.didDrag = false;
      boxSelectStateRef.current.baseSelection = [];
      boxSelectStateRef.current.itemBounds = [];
      boxSelectStateRef.current.lastSelection = [];
    };
  }, [detachPanListeners, detachBoxSelectListeners, releaseBoardCapture]);

  const stopFocusAnimation = useCallback(() => {
    if (focusTimeoutRef.current !== null) {
      window.clearTimeout(focusTimeoutRef.current);
      focusTimeoutRef.current = null;
    }
    setIsFocusing(false);
  }, []);

  // Cancel any pending focus animation timer on unmount.
  useEffect(() => stopFocusAnimation, [stopFocusAnimation]);

  // Debounce zoom updates for image LOD selection so wheel events never re-render every bubble.
  useEffect(() => {
    const delay = isFocusing ? FOCUS_DURATION_MS : 150;
    const timer = window.setTimeout(() => {
      setSettledZoom(zoom);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [zoom, isFocusing, setSettledZoom]);

  const alignBubblesInGrid = useCallback(() => {
    const {
      currentItems: items,
      setCurrentItems,
      setPan: updatePan,
      setZoom: updateZoom,
      setSettledZoom: updateSettledZoom,
      saveLayout,
    } = useStore.getState();
    if (items.length === 0) return;

    const gap = 48;
    const defaultSize = DEFAULT_BUBBLE_SIZE;
    const padding = 25;
    const boardWidth = boardRef.current?.clientWidth ?? 0;
    const cols = Math.max(1, Math.floor((boardWidth - 40) / (defaultSize + gap)));

    const aligned = items.map((item, index) => {
      const size = item.type === 'image' && item.aspectRatio
        ? getImageDimensions(item.aspectRatio, defaultSize)
        : { width: defaultSize, height: defaultSize };

      return {
        ...item,
        x: padding + (index % cols) * (defaultSize + gap),
        y: padding + Math.floor(index / cols) * (defaultSize + gap),
        width: size.width,
        height: size.height,
      };
    });

    setCurrentItems(aligned);
    updatePan(0, 0);
    updateZoom(1);
    updateSettledZoom(1);
    saveLayout();
  }, []);

  // Auto-arrange bubbles into a grid when opening a folder with no saved positions.
  useEffect(() => {
    if (!currentFolderPath) {
      lastFolderPathRef.current = null;
      return;
    }
    if (lastFolderPathRef.current === currentFolderPath) return;
    lastFolderPathRef.current = currentFolderPath;

    const hasSavedPositions = currentItems.some(item => item.x !== null && item.y !== null);
    if (currentItems.length > 0 && !hasSavedPositions) {
      alignBubblesInGrid();
    }
  }, [currentFolderPath, currentItems, alignBubblesInGrid]);

  // Re-align bubbles into a grid whenever a layout reset is requested.
  useEffect(() => {
    if (resetLayoutTrigger !== lastResetTriggerRef.current) {
      lastResetTriggerRef.current = resetLayoutTrigger;
      alignBubblesInGrid();
    }
  }, [resetLayoutTrigger, alignBubblesInGrid]);

  
  // Handle focus requests by calculating item bounds and animating pan/zoom to fit them.
  useEffect(() => {
    // 1. Exit early if there's no pending request, then clear it so it only runs once.
    if (!focusRequest) return;
    clearFocusRequest();

    const board = boardRef.current;
    if (!board) return;
    

    // 2. Match the requested paths against current items and measure their combined bounding box in the DOM.
    const targetPathSet = new Set(focusRequest.paths);
    const items = useStore.getState().currentItems.filter(item => targetPathSet.has(item.path));
    const isSingleFocus = items.length === 1;
    const content = board.querySelector<HTMLElement>('#board-content');
    // For single-item focus, center strictly on the card/image without shifting upward for the label.
    const bounds = getItemsBoundsFromDom(items, content, !isSingleFocus);
    if (!bounds) return;

    const { minX, minY, maxX, maxY } = bounds;

    // 3. Read the visible viewport dimensions and bail out if the board isn't laid out yet.
    const boardWidth = board.clientWidth;
    const boardHeight = board.clientHeight;
    if (boardWidth <= 0 || boardHeight <= 0) return;

    // 4. Compute available viewport space after subtracting padding (tighter for a single bubble, wider for groups).
    const boxWidth = Math.max(1, maxX - minX);
    const boxHeight = Math.max(1, maxY - minY);
    const padding = isSingleFocus
      ? Math.min(32, boardWidth * 0.08, boardHeight * 0.08)
      : Math.min(64, boardWidth * 0.12, boardHeight * 0.12);
    const availWidth = Math.max(1, boardWidth - padding * 2);
    const availHeight = Math.max(1, boardHeight - padding * 2);

    // 5. Calculate the zoom level that fits the bounding box inside the padded viewport.
    const targetZoom = clamp(Math.min(availWidth / boxWidth, availHeight / boxHeight), MIN_ZOOM, MAX_FOCUS_ZOOM);

    // 6. Compute pan offsets that place the bounding box's center at the center of the viewport.
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    const targetPanX = boardWidth / 2 - centerX * targetZoom;
    const targetPanY = boardHeight / 2 - centerY * targetZoom;

    // 7. Trigger the CSS transition (via `isFocusing`), apply zoom/pan, and clear the focusing flag when done.
    if (focusTimeoutRef.current !== null) {
      window.clearTimeout(focusTimeoutRef.current);
    }
    setIsFocusing(true);
    setZoom(targetZoom);
    setPan(targetPanX, targetPanY);
    focusTimeoutRef.current = window.setTimeout(() => {
      focusTimeoutRef.current = null;
      setIsFocusing(false);
    }, FOCUS_DURATION_MS);
  }, [focusRequest, clearFocusRequest, setPan, setZoom]);

  const handleWheel = (e: React.WheelEvent<HTMLElement>) => {
    stopFocusAnimation();
    if (e.ctrlKey || e.metaKey || (e.deltaZ !== undefined && Math.abs(e.deltaY) < 1)) {
      e.preventDefault();
      const oldZoom = zoom;
      const zoomFactor = Math.exp(-e.deltaY * 0.005);
      const newZoom = clamp(zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);

      const rect = e.currentTarget.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      const newPanX = mouseX - (mouseX - panX) * (newZoom / oldZoom);
      const newPanY = mouseY - (mouseY - panY) * (newZoom / oldZoom);

      setZoom(newZoom);
      setPan(newPanX, newPanY);
    } else {
      setPan(panX - e.deltaX, panY - e.deltaY);
    }
  };

  const startBoxSelect = (e: PointerEvent<HTMLElement>) => {
    const board = boardRef.current;
    if (!board) return;

    e.preventDefault();
    stopFocusAnimation();
    if (panStateRef.current.active) finishPanning();
    if (boxSelectStateRef.current.active) finishBoxSelect();

    const rect = board.getBoundingClientRect();
    const startX = e.clientX - rect.left;
    const startY = e.clientY - rect.top;
    const content = board.querySelector<HTMLElement>('#board-content');
    const cardByPath = new Map<string, HTMLElement>();
    if (content) {
      content.querySelectorAll<HTMLElement>('[data-bubble-path]').forEach(el => {
        const bubblePath = el.dataset.bubblePath;
        const cardEl = el.querySelector<HTMLElement>('.card');
        if (bubblePath && cardEl) cardByPath.set(bubblePath, cardEl);
      });
    }

    const { currentItems: items, selectedPaths } = useStore.getState();
    const baseSelection = [...selectedPaths];
    const itemBounds = items.map(item => ({
      path: item.path,
      bounds: getItemBoundsInContent(item, cardByPath.get(item.path), content, false),
    }));

    boxSelectStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX,
      startY,
      didDrag: false,
      baseSelection,
      itemBounds,
      lastSelection: baseSelection,
    };

    try {
      board.setPointerCapture(e.pointerId);
    } catch {
      // Window listeners still drive and terminate box selection cleanly if capture fails.
    }

    const handleWindowPointerMove = (moveEvent: globalThis.PointerEvent) => {
      const current = boxSelectStateRef.current;
      if (!current.active || current.pointerId !== moveEvent.pointerId) return;
      if (moveEvent.pointerType === 'mouse' && (moveEvent.buttons & 1) === 0) {
        finishBoxSelect({ pointerId: moveEvent.pointerId });
        return;
      }

      const activeBoard = boardRef.current;
      if (!activeBoard) return;
      const boardRect = activeBoard.getBoundingClientRect();
      const currentX = moveEvent.clientX - boardRect.left;
      const currentY = moveEvent.clientY - boardRect.top;

      if (!current.didDrag) {
        if (Math.hypot(currentX - current.startX, currentY - current.startY) < BOX_SELECT_THRESHOLD_PX) {
          return;
        }
        current.didDrag = true;
      }

      const left = Math.min(current.startX, currentX);
      const top = Math.min(current.startY, currentY);
      const width = Math.abs(currentX - current.startX);
      const height = Math.abs(currentY - current.startY);
      setSelectionBox({ left, top, width, height });

      const { panX: currentPanX, panY: currentPanY, zoom: currentZoom } = useStore.getState();
      const boxInContent: ItemBounds = {
        minX: (left - currentPanX) / currentZoom,
        minY: (top - currentPanY) / currentZoom,
        maxX: (left + width - currentPanX) / currentZoom,
        maxY: (top + height - currentPanY) / currentZoom,
      };

      const nextSelectionSet = new Set(current.baseSelection);
      for (const entry of current.itemBounds) {
        if (boundsOverlap(boxInContent, entry.bounds)) {
          nextSelectionSet.add(entry.path);
        }
      }

      const nextSelection = Array.from(nextSelectionSet);
      if (!pathArraysEqual(current.lastSelection, nextSelection)) {
        current.lastSelection = nextSelection;
        setSelectedPaths(nextSelection);
      }
    };

    const handleWindowPointerUp = (endEvent: globalThis.PointerEvent) => {
      finishBoxSelect({ pointerId: endEvent.pointerId });
    };

    const handleWindowPointerCancel = (endEvent: globalThis.PointerEvent) => {
      finishBoxSelect({ pointerId: endEvent.pointerId, restoreSelection: true });
    };

    const handleWindowBlur = () => {
      finishBoxSelect();
    };

    const handleWindowContextMenu = () => {
      finishBoxSelect();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) finishBoxSelect();
    };

    const handleWindowKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        finishBoxSelect({ restoreSelection: true });
      }
    };

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerCancel);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('contextmenu', handleWindowContextMenu);
    window.addEventListener('keydown', handleWindowKeyDown);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    removeBoxSelectListenersRef.current = () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerCancel);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('contextmenu', handleWindowContextMenu);
      window.removeEventListener('keydown', handleWindowKeyDown);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  };

  const handlePointerDown = (e: PointerEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("board") || target.id === "board-content" || target.closest(".empty-state") || (target.closest(".welcome") && target.tagName !== "BUTTON")) {
      if (e.button === 0 && e.shiftKey && hasActiveFolder) {
        startBoxSelect(e);
        return;
      }

      stopFocusAnimation();
      if (e.button === 0) {
        clearSelection();
      }
      if (boxSelectStateRef.current.active) {
        finishBoxSelect();
      }
      if (panStateRef.current.active) {
        finishPanning();
      }

      const buttonMask = e.button === 0 ? 1 : e.button === 1 ? 4 : e.button === 2 ? 2 : 0;
      const { panX: currentPanX, panY: currentPanY } = useStore.getState();
      panStateRef.current = {
        active: true,
        pointerId: e.pointerId,
        buttonMask,
        offsetX: e.clientX - currentPanX,
        offsetY: e.clientY - currentPanY,
      };

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // Window listeners still drive and terminate panning cleanly if capture fails.
      }

      const handleWindowPointerMove = (moveEvent: globalThis.PointerEvent) => {
        const current = panStateRef.current;
        if (!current.active || current.pointerId !== moveEvent.pointerId) return;
        if (
          moveEvent.pointerType === 'mouse' &&
          (current.buttonMask === 0 ? moveEvent.buttons === 0 : (moveEvent.buttons & current.buttonMask) === 0)
        ) {
          finishPanning(moveEvent.pointerId);
          return;
        }
        setPan(moveEvent.clientX - current.offsetX, moveEvent.clientY - current.offsetY);
      };

      const handleWindowPointerUpOrCancel = (endEvent: globalThis.PointerEvent) => {
        finishPanning(endEvent.pointerId);
      };

      const handleWindowBlur = () => {
        finishPanning();
      };

      const handleWindowContextMenu = () => {
        finishPanning();
      };

      const handleVisibilityChange = () => {
        if (document.hidden) finishPanning();
      };

      const handleWindowKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape') finishPanning();
      };

      window.addEventListener('pointermove', handleWindowPointerMove);
      window.addEventListener('pointerup', handleWindowPointerUpOrCancel);
      window.addEventListener('pointercancel', handleWindowPointerUpOrCancel);
      window.addEventListener('blur', handleWindowBlur);
      window.addEventListener('contextmenu', handleWindowContextMenu);
      window.addEventListener('keydown', handleWindowKeyDown);
      document.addEventListener('visibilitychange', handleVisibilityChange);

      removePanListenersRef.current = () => {
        window.removeEventListener('pointermove', handleWindowPointerMove);
        window.removeEventListener('pointerup', handleWindowPointerUpOrCancel);
        window.removeEventListener('pointercancel', handleWindowPointerUpOrCancel);
        window.removeEventListener('blur', handleWindowBlur);
        window.removeEventListener('contextmenu', handleWindowContextMenu);
        window.removeEventListener('keydown', handleWindowKeyDown);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }
  };

  const handleLostPointerCapture = (e: PointerEvent<HTMLElement>) => {
    finishPanning(e.pointerId);
    finishBoxSelect({ pointerId: e.pointerId });
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setIsDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = async (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (!hasActiveFolder) return;

    const paths = [];
    for (const file of Array.from(e.dataTransfer.files)) {
      try {
        const filePath = window.api.getPathForFile(file);
        if (filePath) paths.push(filePath);
      } catch {
        // Ignore
      }
    }

    if (!paths.length) return;
    try {
      const { currentPath } = useStore.getState();
      if (!currentPath) return;
      await window.api.copyEntriesInto(currentPath, paths);

      const rect = e.currentTarget.getBoundingClientRect();
      setRipple({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      setTimeout(() => setRipple(null), 700);

      await refreshCurrentFolder();
    } catch (error) {
      console.error(error);
      alert(String(error));
    }
  };

  const handleChooseFolder = async () => {
    const chosen = await window.api.chooseFolder();
    if (chosen) await openFolder(chosen);
  };

  const handleQuickTemplate = async () => {
    const chosen = await window.api.chooseFolder();
    if (chosen) {
      await window.api.createTemplate(chosen);
      await openFolder(chosen);
    }
  };



  // Derive canvas dimensions from item metadata rather than mounted DOM nodes
  // so board size stays stable even if offscreen bubbles are unmounted later.
  const boardBounds = useMemo(
    () => (hasActiveFolder ? getItemsBounds(currentItems) : null),
    [hasActiveFolder, currentItems]
  );

  const boardContentStyle: React.CSSProperties = {
    transform: `translate(${panX}px, ${panY}px) scale(${zoom})`,
    ...(boardBounds
      ? {
        width: `${Math.max(0, Math.ceil(boardBounds.maxX))}px`,
        height: `${Math.max(0, Math.ceil(boardBounds.maxY))}px`,
      }
      : {}),
  };

  return (
    <section
      ref={boardRef}
      className={`board ${isDragOver ? 'drag-over' : ''} ${selectionBox ? 'box-selecting' : ''}`}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onLostPointerCapture={handleLostPointerCapture}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}  >
      <div
        id="board-content"
        className={isFocusing ? 'focusing' : undefined}
        style={boardContentStyle}
      >
        {!hasActiveFolder ? (
          <div className="welcome">
            <div className="welcome-bubble">🫧</div>
            <h1>Bubble File Manager</h1>
            <p>Turn your folders into a visual workspace.</p>
            <button onClick={handleChooseFolder}>Choose a folder to begin</button>
            <button onClick={handleQuickTemplate}>Create a sample template</button>
          </div>
        ) : currentItems.length === 0 ? (
          <div className="empty-state">
            <div>🫧</div><strong>Nothing here yet</strong><span>Drop files here or right-click to create a folder.</span>
          </div>
        ) : (
          currentItems.map(item => <Bubble key={item.path} item={item} />)
        )}
      </div>
      {selectionBox && (
        <div
          className="selection-box"
          style={{
            left: selectionBox.left,
            top: selectionBox.top,
            width: selectionBox.width,
            height: selectionBox.height,
          }}
        />
      )}
      <SelectionDock />
      {ripple && (
        <div className="drop-ripple" style={{ left: ripple.x, top: ripple.y }} />
      )}
    </section>
  );
}
