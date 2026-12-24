// =============================================================================
// store.ts — Central Zustand state store for the renderer.
//
// Holds the active folder path, current folder's bubble items,
// app-persisted pinned shortcuts, temporary session-only visited folders, and
// canvas pan/zoom viewport state.
//
// Components subscribe to slices with `useStore(state => state.<field>)` so
// they only re-render when the values they read change. Outside React (or for
// batch updates), code can access `useStore.getState()` / `useStore.setState()`.
//
// All filesystem reads and persistence (directory listings, bubble layouts, and
// shortcuts) go through `window.api`, which bridges to the Electron main
// process. Navigation saves the current folder layout and resets pan/zoom.
// =============================================================================

import { create } from 'zustand';
import { getFolderName } from './paths';
import type { FileSystemItem, Shortcut } from './types';

export const DEFAULT_BUBBLE_SIZE = 150;
export const MIN_BUBBLE_SIZE = 90;
export const MAX_BUBBLE_SIZE = 420;

export function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

export function getImageDimensions(
    aspectRatio: number,
    majorSide = DEFAULT_BUBBLE_SIZE
): { width: number; height: number } {
    if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) {
        const size = Math.round(clamp(majorSide, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE));
        return { width: size, height: size };
    }

    const clampedMajor = clamp(majorSide, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE);
    if (aspectRatio >= 1) {
        const width = Math.round(clampedMajor);
        const height = Math.max(1, Math.round(width / aspectRatio));
        return { width, height };
    } else {
        const height = Math.round(clampedMajor);
        const width = Math.max(1, Math.round(height * aspectRatio));
        return { width, height };
    }
}

function recordRecentFolder(
    recentFolders: Shortcut[],
    shortcuts: Shortcut[],
    folder: Shortcut
): Shortcut[] {
    if (
        shortcuts.some(item => item.path === folder.path) ||
        recentFolders.some(item => item.path === folder.path)
    ) {
        return recentFolders;
    }
    return [...recentFolders, folder];
}

export interface FocusRequest {
    paths: string[];
    id: number;
}

interface AppState {
    /** Absolute filesystem path of the active folder (`null` when no folder is open). */
    currentPath: string | null;
    /** Files and subfolders inside the active folder, including their bubble positions and dimensions. */
    currentItems: FileSystemItem[];
    /** User-pinned sidebar shortcuts, stored as absolute paths and persisted by the app. */
    shortcuts: Shortcut[];
    /** Unpinned folders visited during the current session (not persisted). */
    recentFolders: Shortcut[];

    /** Horizontal offset (in screen pixels) of the pannable board canvas. */
    panX: number;
    /** Vertical offset (in screen pixels) of the pannable board canvas. */
    panY: number;
    /** Zoom scale multiplier for the board canvas (1 = 100%, clamped between 0.1 and 5 in Board). */
    zoom: number;
    /** Debounced zoom multiplier used by image bubbles for LOD tier selection. */
    settledZoom: number;
    /** Incremented to request that Board re-align all bubbles into a grid. */
    resetLayoutTrigger: number;
    /** Paths of currently selected bubbles inside the active folder. */
    selectedPaths: string[];
    /** One-shot request for Board to pan/zoom to frame specific bubble paths. */
    focusRequest: FocusRequest | null;

    /** Updates the canvas pan offsets in screen pixels. */
    setPan: (x: number, y: number) => void;
    /** Updates the canvas zoom scale multiplier. */
    setZoom: (z: number) => void;
    /** Updates the debounced zoom multiplier used for image LOD selection. */
    setSettledZoom: (z: number) => void;
    /** Replaces the active folder's in-memory bubble items. */
    setCurrentItems: (items: FileSystemItem[]) => void;
    /** Signals Board to align all bubbles in the active folder into a grid. */
    triggerResetLayout: () => void;
    /** Replaces the current bubble selection. */
    setSelectedPaths: (paths: string[]) => void;
    /** Toggles a bubble path in the current selection. */
    toggleSelectItem: (path: string) => void;
    /** Clears all selected bubbles. */
    clearSelection: () => void;
    /** Requests that Board pan and zoom to frame the given bubble paths. */
    requestFocusOnItems: (paths: string[]) => void;
    /** Clears the pending focus request after Board processes it. */
    clearFocusRequest: () => void;
    /** Loads app-persisted shortcuts from the main process. */
    loadShortcuts: () => Promise<void>;
    /** Opens a folder as the active directory, loads its items, records it if unpinned, and resets pan/zoom. */
    openFolder: (folderPath: string) => Promise<void>;
    /** Opens a pinned shortcut folder. */
    openShortcut: (shortcut: Shortcut) => Promise<void>;
    /** Navigates into a subfolder, loads its items, records it if unpinned, and resets pan/zoom. */
    navigateInto: (item: FileSystemItem) => Promise<void>;
    /** Updates a single bubble's in-memory coordinates without writing to disk. */
    updateItemPosition: (path: string, x: number, y: number) => void;
    /** Updates multiple bubbles' in-memory coordinates in a single state update without writing to disk. */
    updateItemsPositions: (updates: Array<{ path: string; x: number; y: number }>) => void;
    /** Updates a single bubble's in-memory width and height without writing to disk. */
    updateItemSize: (path: string, width: number, height: number) => void;
    /** Updates multiple bubbles' in-memory width and height in a single state update without writing to disk. */
    updateItemsSizes: (updates: Array<{ path: string; width: number; height: number }>) => void;
    /** Updates multiple bubbles' in-memory positions and dimensions atomically in one state update. */
    updateItemsTransforms: (updates: Array<{ path: string; x: number; y: number; width: number; height: number }>) => void;
    /** Stores an image bubble's intrinsic aspect ratio and snaps its dimensions to match while preserving scale. */
    setItemAspectRatio: (path: string, aspectRatio: number) => void;
    /** Persists the active folder's current item positions and sizes via `window.api.saveLayout`. */
    saveLayout: () => void;
    /** Pins the active folder as a sidebar shortcut (if not already present), removes it from recents, and persists shortcuts. */
    addShortcutToCurrentFolder: () => Promise<void>;
    /** Removes the shortcut matching `path`, persists the updated list, and keeps it in recents if currently open. */
    removeShortcut: (path: string) => Promise<void>;
    /** Moves the shortcut matching `fromPath` to `targetIndex` and persists the updated order. */
    reorderShortcut: (fromPath: string, targetIndex: number) => Promise<void>;
    /** Removes a folder from the temporary session-only recent list. */
    removeRecentFolder: (path: string) => void;
    /** Re-reads the active folder's contents from disk without resetting the viewport. */
    refreshCurrentFolder: () => Promise<void>;
}

export const useStore = create<AppState>()((set, get) => ({
    currentPath: null,
    currentItems: [],
    shortcuts: [],
    recentFolders: [],
    panX: 0,
    panY: 0,
    zoom: 1,
    settledZoom: 1,
    resetLayoutTrigger: 0,
    selectedPaths: [],
    focusRequest: null,

    setPan: (x, y) => set({ panX: x, panY: y }),
    setZoom: (z) => set({ zoom: z }),
    setSettledZoom: (z) => set((state) => (state.settledZoom === z ? state : { settledZoom: z })),
    setCurrentItems: (items) => set({ currentItems: items }),
    triggerResetLayout: () => set((state) => ({ resetLayoutTrigger: state.resetLayoutTrigger + 1 })),
    setSelectedPaths: (paths) => set({ selectedPaths: Array.from(new Set(paths)) }),
    toggleSelectItem: (path) => set((state) => ({
        selectedPaths: state.selectedPaths.includes(path)
            ? state.selectedPaths.filter(itemPath => itemPath !== path)
            : [...state.selectedPaths, path],
    })),
    clearSelection: () => set((state) => (state.selectedPaths.length === 0 ? state : { selectedPaths: [] })),
    requestFocusOnItems: (paths) => {
        const uniquePaths = Array.from(new Set(paths));
        if (uniquePaths.length === 0) return;
        set((state) => ({
            focusRequest: { paths: uniquePaths, id: (state.focusRequest?.id ?? 0) + 1 },
        }));
    },
    clearFocusRequest: () => set({ focusRequest: null }),

    loadShortcuts: async () => {
        const saved = await window.api.getShortcuts();
        set({ shortcuts: Array.isArray(saved) ? saved : [] });
    },

    openFolder: async (folderPath) => {
        get().saveLayout();
        const items = await window.api.listDir(folderPath);
        const folder = { name: getFolderName(folderPath), path: folderPath };

        set((state) => ({
            currentPath: folderPath,
            currentItems: items,
            recentFolders: recordRecentFolder(state.recentFolders, state.shortcuts, folder),
            selectedPaths: [],
            focusRequest: null,
            panX: 0,
            panY: 0,
            zoom: 1,
            settledZoom: 1,
        }));
    },

    openShortcut: async (shortcut) => {
        await get().openFolder(shortcut.path);
    },

    navigateInto: async (item) => {
        if (!get().currentPath) return;
        await get().openFolder(item.path);
    },

    updateItemPosition: (path, x, y) => {
        set((state) => ({
            currentItems: state.currentItems.map(item =>
                item.path === path ? { ...item, x, y } : item
            )
        }));
    },

    updateItemsPositions: (updates) => {
        if (updates.length === 0) return;
        const byPath = new Map(updates.map(update => [update.path, update]));
        set((state) => ({
            currentItems: state.currentItems.map(item => {
                const next = byPath.get(item.path);
                return next ? { ...item, x: next.x, y: next.y } : item;
            })
        }));
    },

    updateItemSize: (path, width, height) => {
        set((state) => ({
            currentItems: state.currentItems.map(item =>
                item.path === path ? { ...item, width, height } : item
            )
        }));
    },

    updateItemsSizes: (updates) => {
        if (updates.length === 0) return;
        const byPath = new Map(updates.map(update => [update.path, update]));
        set((state) => ({
            currentItems: state.currentItems.map(item => {
                const next = byPath.get(item.path);
                return next ? { ...item, width: next.width, height: next.height } : item;
            })
        }));
    },

    updateItemsTransforms: (updates) => {
        if (updates.length === 0) return;
        const byPath = new Map(updates.map(update => [update.path, update]));
        set((state) => ({
            currentItems: state.currentItems.map(item => {
                const next = byPath.get(item.path);
                return next
                    ? { ...item, x: next.x, y: next.y, width: next.width, height: next.height }
                    : item;
            })
        }));
    },

    setItemAspectRatio: (path, aspectRatio) => {
        if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) return;
        set((state) => {
            let changed = false;
            const currentItems = state.currentItems.map(item => {
                if (item.path !== path || item.type !== 'image') return item;
                const currentMajor = Math.max(
                    item.width || DEFAULT_BUBBLE_SIZE,
                    item.height || DEFAULT_BUBBLE_SIZE
                );
                const { width, height } = getImageDimensions(aspectRatio, currentMajor);
                if (
                    item.aspectRatio === aspectRatio &&
                    item.width === width &&
                    item.height === height
                ) {
                    return item;
                }
                changed = true;
                return { ...item, aspectRatio, width, height };
            });
            return changed ? { currentItems } : state;
        });
    },

    saveLayout: () => {
        const { currentPath, currentItems } = get();
        if (!currentPath) return;
        window.api.saveLayout(currentPath, currentItems).catch(console.error);
    },

    addShortcutToCurrentFolder: async () => {
        const { currentPath, shortcuts } = get();
        if (!currentPath) return;

        if (!shortcuts.some(item => item.path === currentPath)) {
            const newShortcuts = [...shortcuts, { name: getFolderName(currentPath), path: currentPath }];
            await window.api.saveShortcuts(newShortcuts);
            set((state) => ({
                shortcuts: newShortcuts,
                recentFolders: state.recentFolders.filter(item => item.path !== currentPath),
            }));
        }
    },

    removeShortcut: async (pathToRemove) => {
        const { shortcuts } = get();
        const newShortcuts = shortcuts.filter(item => item.path !== pathToRemove);
        await window.api.saveShortcuts(newShortcuts);
        set((state) => {
            const recentFolders = state.currentPath === pathToRemove
                ? recordRecentFolder(state.recentFolders, newShortcuts, { name: getFolderName(pathToRemove), path: pathToRemove })
                : state.recentFolders;
            return { shortcuts: newShortcuts, recentFolders };
        });
    },

    reorderShortcut: async (fromPath, targetIndex) => {
        const { shortcuts } = get();
        const fromIndex = shortcuts.findIndex(item => item.path === fromPath);
        if (fromIndex === -1) return;

        const toIndex = clamp(targetIndex, 0, shortcuts.length - 1);
        if (fromIndex === toIndex) return;

        const newShortcuts = [...shortcuts];
        const [moved] = newShortcuts.splice(fromIndex, 1);
        newShortcuts.splice(toIndex, 0, moved);

        set({ shortcuts: newShortcuts });
        try {
            await window.api.saveShortcuts(newShortcuts);
        } catch (error) {
            console.error(error);
            if (get().shortcuts === newShortcuts) {
                set({ shortcuts });
            }
        }
    },

    removeRecentFolder: (pathToRemove) => {
        set((state) => ({
            recentFolders: state.recentFolders.filter(item => item.path !== pathToRemove),
        }));
    },

    refreshCurrentFolder: async () => {
        const { currentPath } = get();
        if (!currentPath) return;
        const items = await window.api.listDir(currentPath);
        set((state) => {
            const knownRatios = new Map(
                state.currentItems
                    .filter(item => item.aspectRatio !== undefined)
                    .map(item => [item.path, item.aspectRatio as number])
            );
            const validPaths = new Set(items.map((item: FileSystemItem) => item.path));
            return {
                currentItems: items.map((item: FileSystemItem) => {
                    const ratio = knownRatios.get(item.path);
                    return item.type === 'image' && ratio !== undefined
                        ? { ...item, aspectRatio: ratio }
                        : item;
                }),
                selectedPaths: state.selectedPaths.filter(path => validPaths.has(path)),
            };
        });
    }
}));

