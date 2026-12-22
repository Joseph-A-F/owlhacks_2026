import type { DragEvent, PointerEvent } from 'react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import Bubble from './Bubble';
import { clamp, DEFAULT_BUBBLE_SIZE, getImageDimensions, useStore } from './store';

const IMAGE_BORDER_TOTAL = 5;
const BUBBLE_LABEL_ALLOWANCE = 24;
const MAX_FOCUS_ZOOM = 2.5;
const FOCUS_DURATION_MS = 350;

export default function Board() {
  const currentItems = useStore(state => state.currentItems);
  const currentFolderPath = useStore(state => state.stack[state.stack.length - 1]?.path ?? null);
  const hasActiveFolder = currentFolderPath !== null;
  const panX = useStore(state => state.panX);
  const panY = useStore(state => state.panY);
  const zoom = useStore(state => state.zoom);
  const resetLayoutTrigger = useStore(state => state.resetLayoutTrigger);
  const focusRequest = useStore(state => state.focusRequest);
  const setPan = useStore(state => state.setPan);
  const setZoom = useStore(state => state.setZoom);
  const clearSelection = useStore(state => state.clearSelection);
  const clearFocusRequest = useStore(state => state.clearFocusRequest);
  const openFolder = useStore(state => state.openFolder);
  const refreshCurrentFolder = useStore(state => state.refreshCurrentFolder);

  const boardRef = useRef<HTMLElement>(null);
  const lastFolderPathRef = useRef<string | null>(null);
  const lastResetTriggerRef = useRef(resetLayoutTrigger);
  const focusTimeoutRef = useRef<number | null>(null);

  const [isPanning, setIsPanning] = useState(false);
  const [isFocusing, setIsFocusing] = useState(false);
  const [panStart, setPanStart] = useState({ x: 0, y: 0 });
  const [isDragOver, setIsDragOver] = useState(false);
  const [ripple, setRipple] = useState<{ x: number, y: number } | null>(null);

  const stopFocusAnimation = useCallback(() => {
    if (focusTimeoutRef.current !== null) {
      window.clearTimeout(focusTimeoutRef.current);
      focusTimeoutRef.current = null;
    }
    setIsFocusing(false);
  }, []);

  useEffect(() => stopFocusAnimation, [stopFocusAnimation]);

  const alignBubblesInGrid = useCallback(() => {
    const { currentItems: items, setCurrentItems, setPan: updatePan, setZoom: updateZoom, saveLayout } = useStore.getState();
    if (items.length === 0) return;

    const gap = 24;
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
    saveLayout();
  }, []);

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

  useEffect(() => {
    if (resetLayoutTrigger !== lastResetTriggerRef.current) {
      lastResetTriggerRef.current = resetLayoutTrigger;
      alignBubblesInGrid();
    }
  }, [resetLayoutTrigger, alignBubblesInGrid]);

  useEffect(() => {
    if (!focusRequest) return;
    clearFocusRequest();

    const board = boardRef.current;
    if (!board) return;

    const targetPathSet = new Set(focusRequest.paths);
    const items = useStore.getState().currentItems.filter(item => targetPathSet.has(item.path));
    if (items.length === 0) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const item of items) {
      const left = item.x ?? 0;
      const top = item.y ?? 0;
      const width = item.width || DEFAULT_BUBBLE_SIZE;
      const height = item.height || DEFAULT_BUBBLE_SIZE;
      const extraBorder = item.type === 'image' ? IMAGE_BORDER_TOTAL : 0;

      minX = Math.min(minX, left);
      minY = Math.min(minY, top);
      maxX = Math.max(maxX, left + width + extraBorder);
      maxY = Math.max(maxY, top + height + extraBorder + BUBBLE_LABEL_ALLOWANCE);
    }

    const boardWidth = board.clientWidth;
    const boardHeight = board.clientHeight;
    if (boardWidth <= 0 || boardHeight <= 0) return;

    const boxWidth = Math.max(1, maxX - minX);
    const boxHeight = Math.max(1, maxY - minY);
    const padding = Math.min(80, boardWidth * 0.12, boardHeight * 0.12);
    const availWidth = Math.max(1, boardWidth - padding * 2);
    const availHeight = Math.max(1, boardHeight - padding * 2);

    const targetZoom = clamp(Math.min(availWidth / boxWidth, availHeight / boxHeight), 0.1, MAX_FOCUS_ZOOM);
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    const targetPanX = boardWidth / 2 - centerX * targetZoom;
    const targetPanY = boardHeight / 2 - centerY * targetZoom;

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
      const newZoom = clamp(zoom * zoomFactor, 0.1, 5);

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

  const handlePointerDown = (e: PointerEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("board") || target.id === "board-content" || target.closest(".empty-state") || (target.closest(".welcome") && target.tagName !== "BUTTON")) {
      stopFocusAnimation();
      if (e.button === 0) {
        clearSelection();
      }
      setIsPanning(true);
      setPanStart({ x: e.clientX - panX, y: e.clientY - panY });
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLElement>) => {
    if (isPanning) {
      setPan(e.clientX - panStart.x, e.clientY - panStart.y);
    }
  };

  const handlePointerUpOrCancel = (e: PointerEvent<HTMLElement>) => {
    if (isPanning) {
      setIsPanning(false);
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }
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
      const { stack } = useStore.getState();
      const currentFolder = stack[stack.length - 1];
      await window.api.copyEntriesInto(currentFolder.path, paths);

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



  return (
    <section
      ref={boardRef}
      className={`board ${isDragOver ? 'drag-over' : ''}`}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}  >
      <div
        id="board-content"
        className={isFocusing ? 'focusing' : undefined}
        style={{ transform: `translate(${panX}px, ${panY}px) scale(${zoom})` }}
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
      {ripple && (
        <div className="drop-ripple" style={{ left: ripple.x, top: ripple.y }} />
      )}
    </section>
  );
}
