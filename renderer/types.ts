export type LodTier = '256' | '512' | '1024' | 'full';

export interface FileSystemItem {
    name: string;
    path: string;
    type: 'folder' | 'image' | 'text' | 'app' | 'unknown';
    x: number | null;
    y: number | null;
    width: number;
    height: number;
    aspectRatio?: number;
    size?: number;
    modifiedMs?: number;
    preview?: string;
    version?: string;
}

export interface StackEntry {
    name: string;
    path: string;
}

export interface Shortcut {
    name: string;
    path: string;
}

declare global {
    interface Window {
        api: any;
    }
}

