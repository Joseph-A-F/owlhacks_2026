import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, PointerEvent as ReactPointerEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useStore } from './store';
import type { Shortcut } from './types';

const DRAG_THRESHOLD_PX = 5;

interface ShortcutDragState {
  path: string;
  pointerId: number;
  startX: number;
  startY: number;
  isDragging: boolean;
  dropBoundary: number | null;
}

interface SidebarProps {
  children: ReactNode;
}

export default function Sidebar({ children }: SidebarProps) {
  const currentFolderPath = useStore(state => state.currentPath);
  const openFolder = useStore(state => state.openFolder);
  const openShortcut = useStore(state => state.openShortcut);
  const shortcuts = useStore(state => state.shortcuts);
  const recentFolders = useStore(state => state.recentFolders);
  const addShortcutToCurrentFolder = useStore(state => state.addShortcutToCurrentFolder);
  const removeShortcut = useStore(state => state.removeShortcut);
  const reorderShortcut = useStore(state => state.reorderShortcut);
  const removeRecentFolder = useStore(state => state.removeRecentFolder);
  const refreshCurrentFolder = useStore(state => state.refreshCurrentFolder);

  const [draggingPath, setDraggingPath] = useState<string | null>(null);
  const [dropBoundary, setDropBoundary] = useState<number | null>(null);

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragStateRef = useRef<ShortcutDragState | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const isCurrentFolderPinned = currentFolderPath !== null && shortcuts.some(s => s.path === currentFolderPath);

  useEffect(() => {
    return () => {
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
    };
  }, []);

  const clearDrag = () => {
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
    dragStateRef.current = null;
    setDraggingPath(null);
    setDropBoundary(null);
  };

  const getDropBoundary = (clientY: number, currentShortcuts: Shortcut[]): number => {
    for (let i = 0; i < currentShortcuts.length; i++) {
      const row = rowRefs.current.get(currentShortcuts[i].path);
      if (!row) continue;
      const rect = row.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return i;
      }
    }
    return currentShortcuts.length;
  };

  const handleShortcutPointerDown = (e: ReactPointerEvent<HTMLDivElement>, shortcutPath: string) => {
    if (e.button !== 0 || shortcuts.length < 2) return;
    if ((e.target as HTMLElement).closest('.remove-shortcut')) return;

    clearDrag();

    const state: ShortcutDragState = {
      path: shortcutPath,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      isDragging: false,
      dropBoundary: null,
    };
    dragStateRef.current = state;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const active = dragStateRef.current;
      if (!active || moveEvent.pointerId !== active.pointerId) return;

      if (!active.isDragging) {
        const distance = Math.hypot(moveEvent.clientX - active.startX, moveEvent.clientY - active.startY);
        if (distance < DRAG_THRESHOLD_PX) return;
        active.isDragging = true;
        suppressClickRef.current = true;
        window.getSelection()?.removeAllRanges();
        setDraggingPath(active.path);
      }

      const currentShortcuts = useStore.getState().shortcuts;
      const fromIndex = currentShortcuts.findIndex(item => item.path === active.path);
      if (fromIndex === -1) {
        clearDrag();
        return;
      }

      const boundary = getDropBoundary(moveEvent.clientY, currentShortcuts);
      const targetIndex = boundary > fromIndex ? boundary - 1 : boundary;
      const nextBoundary = targetIndex === fromIndex ? null : boundary;

      if (active.dropBoundary !== nextBoundary) {
        active.dropBoundary = nextBoundary;
        setDropBoundary(nextBoundary);
      }
    };

    const finishDrag = (endEvent: PointerEvent, commit: boolean) => {
      const active = dragStateRef.current;
      if (!active || endEvent.pointerId !== active.pointerId) return;

      const { path, isDragging, dropBoundary: finalBoundary } = active;
      clearDrag();

      if (isDragging) {
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }

      if (commit && isDragging && finalBoundary !== null) {
        const currentShortcuts = useStore.getState().shortcuts;
        const fromIndex = currentShortcuts.findIndex(item => item.path === path);
        if (fromIndex !== -1) {
          const targetIndex = finalBoundary > fromIndex ? finalBoundary - 1 : finalBoundary;
          reorderShortcut(path, targetIndex);
        }
      }
    };

    const handlePointerUp = (upEvent: PointerEvent) => finishDrag(upEvent, true);
    const handlePointerCancel = (cancelEvent: PointerEvent) => finishDrag(cancelEvent, false);
    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        const wasDragging = dragStateRef.current?.isDragging ?? false;
        clearDrag();
        if (wasDragging) {
          const resetSuppressClick = () => {
            window.removeEventListener('pointerup', resetSuppressClick);
            window.removeEventListener('pointercancel', resetSuppressClick);
            setTimeout(() => {
              suppressClickRef.current = false;
            }, 0);
          };
          window.addEventListener('pointerup', resetSuppressClick);
          window.addEventListener('pointercancel', resetSuppressClick);
        }
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown);

    cleanupListenersRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown);
    };
  };

  const handleShortcutKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, shortcut: Shortcut, index: number) => {
    if (!e.altKey) return;
    if (e.key === 'ArrowUp' && index > 0) {
      e.preventDefault();
      reorderShortcut(shortcut.path, index - 1);
    } else if (e.key === 'ArrowDown' && index < shortcuts.length - 1) {
      e.preventDefault();
      reorderShortcut(shortcut.path, index + 1);
    }
  };

  const handleShortcutClick = async (shortcut: Shortcut) => {
    try {
      await openShortcut(shortcut);
    } catch {
      alert("That shortcut no longer exists.");
    }
  };

  const handleRecentClick = async (folder: Shortcut) => {
    try {
      await openFolder(folder.path);
    } catch {
      alert("That folder no longer exists.");
      removeRecentFolder(folder.path);
    }
  };

  const handleUploadFiles = async () => {
    if (!currentFolderPath) {
      const chosen = await window.api.chooseFolder();
      if (chosen) await openFolder(chosen);
      return;
    }
    const filePaths = await window.api.chooseFiles();
    if (!filePaths.length) return;
    try {
      const activePath = useStore.getState().currentPath;
      if (!activePath) return;
      await window.api.copyEntriesInto(activePath, filePaths);
      await refreshCurrentFolder();
    } catch (error) {
      console.error(error);
      alert(String(error));
    }
  };

  const handleOpenFolder = async () => {
    const chosen = await window.api.chooseFolder();
    if (!chosen) return;
    await openFolder(chosen);
  };

  return (
    <>
      <aside className="sidebar">
        <div className="brand">🫧<span>Bubble</span></div>

        <div className="sidebar-lists">
          <div className="section-title">Shortcuts</div>
          <div className={`shortcuts ${draggingPath !== null ? 'is-dragging' : ''}`}>
            {shortcuts.map((shortcut, index) => {
              const isActive = currentFolderPath === shortcut.path;
              const isDragging = draggingPath === shortcut.path;
              const isDropBefore = dropBoundary === index;
              const isDropAfter = dropBoundary === shortcuts.length && index === shortcuts.length - 1;
              const rowClassName = [
                'shortcut-row',
                isDragging ? 'dragging' : '',
                isDropBefore ? 'drop-before' : '',
                isDropAfter ? 'drop-after' : '',
              ].filter(Boolean).join(' ');

              return (
                <div
                  key={shortcut.path}
                  ref={(el) => {
                    if (el) {
                      rowRefs.current.set(shortcut.path, el);
                    } else {
                      rowRefs.current.delete(shortcut.path);
                    }
                  }}
                  className={rowClassName}
                  onPointerDown={(e) => handleShortcutPointerDown(e, shortcut.path)}
                >
                  <button
                    className={`shortcut ${isActive ? 'active' : ''}`}
                    title={`Go to ${shortcut.path}`}
                    aria-current={isActive ? 'true' : undefined}
                    onClick={(e) => {
                      if (suppressClickRef.current) {
                        e.preventDefault();
                        return;
                      }
                      handleShortcutClick(shortcut);
                    }}
                    onKeyDown={(e) => handleShortcutKeyDown(e, shortcut, index)}
                  >
                    ★ {shortcut.name}
                  </button>
                  <button
                    className="remove-shortcut"
                    title="Delete shortcut"
                    aria-label={`Delete shortcut for ${shortcut.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeShortcut(shortcut.path);
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>

          <button
            className="add-shortcut"
            title="Add the current folder as a shortcut"
            disabled={!currentFolderPath || isCurrentFolderPinned}
            onClick={(e) => {
              e.stopPropagation();
              if (currentFolderPath && !isCurrentFolderPinned) {
                addShortcutToCurrentFolder();
              }
            }}
          >
            ＋ Add Shortcut
          </button>

          {recentFolders.length > 0 && (
            <>
              <div className="section-title">Recent</div>
              <div className="recent-folders">
                {recentFolders.map(folder => {
                  const isActive = currentFolderPath === folder.path;
                  return (
                    <div key={folder.path} className="shortcut-row">
                      <button
                        className={`shortcut ${isActive ? 'active' : ''}`}
                        title={`Go to ${folder.path}`}
                        aria-current={isActive ? 'true' : undefined}
                        onClick={() => handleRecentClick(folder)}
                      >
                        {folder.name}
                      </button>
                      <button
                        className="remove-shortcut"
                        title="Remove from recent"
                        aria-label={`Remove ${folder.name} from recent`}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeRecentFolder(folder.path);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <div className="sidebar-actions">
          <button className="action-button" onClick={handleUploadFiles}>⬆ Upload Files</button>
          <button className="action-button" onClick={handleOpenFolder}>Open Folder</button>
        </div>
      </aside>
      {children}
    </>
  );
}

