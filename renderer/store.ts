// =============================================================================
// store.ts — Central Zustand state store for the renderer.
//
// Holds the breadcrumb navigation stack, current folder's bubble items,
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
import type { FileSystemItem, Shortcut, StackEntry } from './types';

function getFolderName(folderPath: string): string {
    const trimmed = folderPath.replace(/[\\/]+$/, '');
    return trimmed.split(/[\\/]/).pop() || folderPath;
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

interface AppState {
    /** Breadcrumb trail from the opened folder (`stack[0]`) to the active folder (`stack[stack.length - 1]`). */
    stack: StackEntry[];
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
    /** Incremented to request that Board re-align all bubbles into a grid. */
    resetLayoutTrigger: number;

    /** Updates the canvas pan offsets in screen pixels. */
    setPan: (x: number, y: number) => void;
    /** Updates the canvas zoom scale multiplier. */
    setZoom: (z: number) => void;
    /** Replaces the active folder's in-memory bubble items. */
    setCurrentItems: (items: FileSystemItem[]) => void;
    /** Signals Board to align all bubbles in the active folder into a grid. */
    triggerResetLayout: () => void;
    /** Loads app-persisted shortcuts from the main process. */
    loadShortcuts: () => Promise<void>;
    /** Opens a folder as the base of the breadcrumb stack, loads its items, records it if unpinned, and resets pan/zoom. */
    openFolder: (folderPath: string) => Promise<void>;
    /** Opens a pinned shortcut folder. */
    openShortcut: (shortcut: Shortcut) => Promise<void>;
    /** Jumps back to the breadcrumb entry at `index`, reloads its items, and resets pan/zoom. */
    navigateTo: (index: number) => Promise<void>;
    /** Pushes a subfolder onto `stack`, loads its items, records it if unpinned, and resets pan/zoom. */
    navigateInto: (item: FileSystemItem) => Promise<void>;
    /** Updates a single bubble's in-memory coordinates without writing to disk. */
    updateItemPosition: (path: string, x: number, y: number) => void;
    /** Updates a single bubble's in-memory width and height without writing to disk. */
    updateItemSize: (path: string, width: number, height: number) => void;
    /** Persists the active folder's current item positions and sizes via `window.api.saveLayout`. */
    saveLayout: () => void;
    /** Pins the active folder as a sidebar shortcut (if not already present), removes it from recents, and persists shortcuts. */
    addShortcutToCurrentFolder: () => Promise<void>;
    /** Removes the shortcut matching `path`, persists the updated list, and keeps it in recents if currently open. */
    removeShortcut: (path: string) => Promise<void>;
    /** Removes a folder from the temporary session-only recent list. */
    removeRecentFolder: (path: string) => void;
    /** Re-reads the active folder's contents from disk without resetting the navigation stack or viewport. */
    refreshCurrentFolder: () => Promise<void>;
}

export const useStore = create<AppState>()((set, get) => ({
    stack: [],
    currentItems: [],
    shortcuts: [],
    recentFolders: [],
    panX: 0,
    panY: 0,
    zoom: 1,
    resetLayoutTrigger: 0,

    setPan: (x, y) => set({ panX: x, panY: y }),
    setZoom: (z) => set({ zoom: z }),
    setCurrentItems: (items) => set({ currentItems: items }),
    triggerResetLayout: () => set((state) => ({ resetLayoutTrigger: state.resetLayoutTrigger + 1 })),

    loadShortcuts: async () => {
        const saved = await window.api.getShortcuts();
        set({ shortcuts: Array.isArray(saved) ? saved : [] });
    },

    openFolder: async (folderPath) => {
        get().saveLayout();
        const items = await window.api.listDir(folderPath);
        const folder = { name: getFolderName(folderPath), path: folderPath };

        set((state) => ({
            stack: [folder],
            currentItems: items,
            recentFolders: recordRecentFolder(state.recentFolders, state.shortcuts, folder),
            panX: 0,
            panY: 0,
            zoom: 1,
        }));
    },

    openShortcut: async (shortcut) => {
        await get().openFolder(shortcut.path);
    },

    navigateTo: async (index) => {
        const { stack } = get();
        if (stack.length === 0 || index < 0 || index >= stack.length) return;
        get().saveLayout();
        const newStack = stack.slice(0, index + 1);
        const items = await window.api.listDir(newStack[newStack.length - 1].path);
        set({ stack: newStack, currentItems: items, panX: 0, panY: 0, zoom: 1 });
    },

    navigateInto: async (item) => {
        const { stack } = get();
        if (stack.length === 0) return;
        get().saveLayout();
        const entry = { name: item.name, path: item.path };
        const items = await window.api.listDir(item.path);
        set((state) => ({
            stack: [...stack, entry],
            currentItems: items,
            recentFolders: recordRecentFolder(state.recentFolders, state.shortcuts, entry),
            panX: 0,
            panY: 0,
            zoom: 1,
        }));
    },

    updateItemPosition: (path, x, y) => {
        set((state) => ({
            currentItems: state.currentItems.map(item =>
                item.path === path ? { ...item, x, y } : item
            )
        }));
    },

    updateItemSize: (path, width, height) => {
        set((state) => ({
            currentItems: state.currentItems.map(item =>
                item.path === path ? { ...item, width, height } : item
            )
        }));
    },

    saveLayout: () => {
        const { stack, currentItems } = get();
        if (stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];
        window.api.saveLayout(currentFolder.path, currentItems).catch(console.error);
    },

    addShortcutToCurrentFolder: async () => {
        const { stack, shortcuts } = get();
        if (stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];

        if (!shortcuts.some(item => item.path === currentFolder.path)) {
            const newShortcuts = [...shortcuts, { name: currentFolder.name, path: currentFolder.path }];
            await window.api.saveShortcuts(newShortcuts);
            set((state) => ({
                shortcuts: newShortcuts,
                recentFolders: state.recentFolders.filter(item => item.path !== currentFolder.path),
            }));
        }
    },

    removeShortcut: async (pathToRemove) => {
        const { shortcuts } = get();
        const newShortcuts = shortcuts.filter(item => item.path !== pathToRemove);
        await window.api.saveShortcuts(newShortcuts);
        set((state) => {
            const currentFolder = state.stack[state.stack.length - 1];
            const recentFolders = currentFolder && currentFolder.path === pathToRemove
                ? recordRecentFolder(state.recentFolders, newShortcuts, currentFolder)
                : state.recentFolders;
            return { shortcuts: newShortcuts, recentFolders };
        });
    },

    removeRecentFolder: (pathToRemove) => {
        set((state) => ({
            recentFolders: state.recentFolders.filter(item => item.path !== pathToRemove),
        }));
    },

    refreshCurrentFolder: async () => {
        const { stack } = get();
        if (stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];
        const items = await window.api.listDir(currentFolder.path);
        set({ currentItems: items });
    }
}));

