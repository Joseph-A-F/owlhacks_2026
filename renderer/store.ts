// =============================================================================
// store.ts — Central Zustand state store for the renderer.
//
// Holds the active root folder, breadcrumb navigation stack, current folder's
// bubble items, pinned shortcuts, and canvas pan/zoom viewport state.
//
// Components subscribe to slices with `useStore(state => state.<field>)` so
// they only re-render when the values they read change. Outside React (or for
// batch updates), code can access `useStore.getState()` / `useStore.setState()`.
//
// All filesystem reads and persistence (directory listings, bubble layouts, and
// shortcuts) go through `window.api`, which bridges to the Electron main
// process. Navigation resets the viewport pan/zoom; layout edits update local
// state immediately and are persisted when `saveLayout()` is called.
// =============================================================================

import { create } from 'zustand';
import type { FileSystemItem, Shortcut, StackEntry } from './types';

// TODO: Remove Home Folder behavior. Bubble File Manager should just have the shortcut feature
//  - shortcuts should be persistently saved by the app 
//  - unopened shortcuts should have a completely flat button   

interface AppState {
    /** Absolute path to the currently opened root ("Home") folder, or null before one is chosen. */
    root: string | null;
    /** Breadcrumb trail from the root folder (`stack[0]`) to the active folder (`stack[stack.length - 1]`). */
    stack: StackEntry[];
    /** Files and subfolders inside the active folder, including their bubble positions and dimensions. */
    currentItems: FileSystemItem[];
    /** User-pinned sidebar shortcuts, stored as paths relative to `root` (`"."` represents Home). */
    shortcuts: Shortcut[];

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
    /** Opens a root folder, loads its saved shortcuts and top-level items, and resets pan/zoom. */
    openRoot: (folderPath: string) => Promise<void>;
    /** Jumps back to the breadcrumb entry at `index`, reloads its items, and resets pan/zoom. */
    navigateTo: (index: number) => Promise<void>;
    /** Pushes a subfolder onto `stack`, loads its items, and resets pan/zoom. */
    navigateInto: (item: FileSystemItem) => Promise<void>;
    /** Updates a single bubble's in-memory coordinates without writing to disk. */
    updateItemPosition: (path: string, x: number, y: number) => void;
    /** Updates a single bubble's in-memory width and height without writing to disk. */
    updateItemSize: (path: string, width: number, height: number) => void;
    /** Persists the active folder's current item positions and sizes via `window.api.saveLayout`. */
    saveLayout: () => void;
    /** Pins the active folder as a sidebar shortcut (if not already present) and persists shortcuts. */
    addShortcutToCurrentFolder: () => Promise<void>;
    /** Removes the shortcut matching `path` (relative to `root`) and persists the updated list. */
    removeShortcut: (path: string) => Promise<void>;
    /** Re-reads the active folder's contents from disk without resetting the navigation stack or viewport. */
    refreshCurrentFolder: () => Promise<void>;
}

export const useStore = create<AppState>()((set, get) => ({
    root: null,
    stack: [],
    currentItems: [],
    shortcuts: [],
    panX: 0,
    panY: 0,
    zoom: 1,
    resetLayoutTrigger: 0,

    setPan: (x, y) => set({ panX: x, panY: y }),
    setZoom: (z) => set({ zoom: z }),
    setCurrentItems: (items) => set({ currentItems: items }),
    triggerResetLayout: () => set((state) => ({ resetLayoutTrigger: state.resetLayoutTrigger + 1 })),

    openRoot: async (folderPath) => {
        const stack = [{ name: "Home", path: folderPath }];
        const state = await window.api.getState(folderPath);
        const shortcuts = Array.isArray(state.shortcuts) ? state.shortcuts : [];
        const items = await window.api.listDir(folderPath, folderPath);

        set({ root: folderPath, stack, shortcuts, currentItems: items, panX: 0, panY: 0, zoom: 1 });
    },

    navigateTo: async (index) => {
        const { root, stack } = get();
        if (!root) return;
        const newStack = stack.slice(0, index + 1);
        const items = await window.api.listDir(root, newStack[newStack.length - 1].path);
        set({ stack: newStack, currentItems: items, panX: 0, panY: 0, zoom: 1 });
    },

    navigateInto: async (item) => {
        const { root, stack } = get();
        if (!root) return;
        const newStack = [...stack, { name: item.name, path: item.path }];
        const items = await window.api.listDir(root, item.path);
        set({ stack: newStack, currentItems: items, panX: 0, panY: 0, zoom: 1 });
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
        const { root, stack, currentItems } = get();
        if (!root || stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];
        window.api.saveLayout(root, currentFolder.path, currentItems).catch(console.error);
    },

    addShortcutToCurrentFolder: async () => {
        const { root, stack, shortcuts } = get();
        if (!root || stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];
        const targetPath = currentFolder.path;
        const relative = targetPath === root ? "." : targetPath.slice(root.length + 1);
        const name = relative === "." ? "Home" : relative.split(/[\\/]/).pop() || "Folder";

        if (!shortcuts.some(item => item.path === relative)) {
            const newShortcuts = [...shortcuts, { name, path: relative }];
            await window.api.saveShortcuts(root, newShortcuts);
            set({ shortcuts: newShortcuts });
        }
    },

    removeShortcut: async (pathToRemove) => {
        const { root, shortcuts } = get();
        if (!root) return;
        const newShortcuts = shortcuts.filter(item => item.path !== pathToRemove);
        await window.api.saveShortcuts(root, newShortcuts);
        set({ shortcuts: newShortcuts });
    },

    refreshCurrentFolder: async () => {
        const { root, stack } = get();
        if (!root || stack.length === 0) return;
        const currentFolder = stack[stack.length - 1];
        const items = await window.api.listDir(root, currentFolder.path);
        set({ currentItems: items });
    }
}));

