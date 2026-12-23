import type { StackEntry } from './types';

const WINDOWS_DRIVE_ROOT_RE = /^([A-Za-z]:)(?:[\\/]+|$)/;
const WINDOWS_UNC_ROOT_RE = /^(\\\\|\/\/)([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]+|$)/;

/**
 * Splits a full POSIX or Windows filesystem path into clickable breadcrumb
 * entries from the filesystem root down to the target folder.
 */
export function buildPathStack(fullPath: string): StackEntry[] {
    if (!fullPath) return [];

    // Windows UNC path: \\server\share\dir\sub
    const uncMatch = fullPath.match(WINDOWS_UNC_ROOT_RE);
    if (uncMatch) {
        const [, , server, share] = uncMatch;
        const rootName = `\\\\${server}\\${share}`;
        const rootPath = `${rootName}\\`;
        const rest = fullPath.slice(uncMatch[0].length);
        const segments = rest.split(/[\\/]+/).filter(Boolean);
        const entries: StackEntry[] = [{ name: rootName, path: rootPath }];
        let running = rootPath;
        for (const segment of segments) {
            running = running.endsWith('\\') ? `${running}${segment}` : `${running}\\${segment}`;
            entries.push({ name: segment, path: running });
        }
        return entries;
    }

    // Windows drive path: C:\Users\alice\app
    const driveMatch = fullPath.match(WINDOWS_DRIVE_ROOT_RE);
    if (driveMatch) {
        const drive = driveMatch[1];
        const rootPath = `${drive}\\`;
        const rest = fullPath.slice(driveMatch[0].length);
        const segments = rest.split(/[\\/]+/).filter(Boolean);
        const entries: StackEntry[] = [{ name: drive, path: rootPath }];
        let running = rootPath;
        for (const segment of segments) {
            running = running.endsWith('\\') ? `${running}${segment}` : `${running}\\${segment}`;
            entries.push({ name: segment, path: running });
        }
        return entries;
    }

    // POSIX absolute path: /Users/alice/app
    if (fullPath.startsWith('/')) {
        const segments = fullPath.split(/\/+/).filter(Boolean);
        const entries: StackEntry[] = [{ name: '/', path: '/' }];
        let running = '';
        for (const segment of segments) {
            running = `${running}/${segment}`;
            entries.push({ name: segment, path: running });
        }
        return entries;
    }

    // Fallback for unexpected relative paths
    const sep = fullPath.includes('\\') ? '\\' : '/';
    const segments = fullPath.split(/[\\/]+/).filter(Boolean);
    const entries: StackEntry[] = [];
    let running = '';
    for (const segment of segments) {
        running = running ? `${running}${sep}${segment}` : segment;
        entries.push({ name: segment, path: running });
    }
    return entries;
}

/** Returns the display name for a folder path (its trailing segment, or root). */
export function getFolderName(fullPath: string): string {
    return buildPathStack(fullPath).at(-1)?.name ?? fullPath;
}
