import type { ReactNode } from 'react';
import { useStore } from './store';
import type { Shortcut } from './types';

interface SidebarProps {
  children: ReactNode;
}

export default function Sidebar({ children }: SidebarProps) {
  const stack = useStore(state => state.stack);
  const openFolder = useStore(state => state.openFolder);
  const openShortcut = useStore(state => state.openShortcut);
  const shortcuts = useStore(state => state.shortcuts);
  const recentFolders = useStore(state => state.recentFolders);
  const addShortcutToCurrentFolder = useStore(state => state.addShortcutToCurrentFolder);
  const removeShortcut = useStore(state => state.removeShortcut);
  const removeRecentFolder = useStore(state => state.removeRecentFolder);
  const refreshCurrentFolder = useStore(state => state.refreshCurrentFolder);

  const currentFolderPath = stack[stack.length - 1]?.path ?? null;
  const isCurrentFolderPinned = currentFolderPath !== null && shortcuts.some(s => s.path === currentFolderPath);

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
    if (stack.length === 0) {
      const chosen = await window.api.chooseFolder();
      if (chosen) await openFolder(chosen);
      return;
    }
    const filePaths = await window.api.chooseFiles();
    if (!filePaths.length) return;
    try {
      const currentFolder = useStore.getState().stack[useStore.getState().stack.length - 1];
      await window.api.copyEntriesInto(currentFolder.path, filePaths);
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
          <div className="shortcuts">
            {shortcuts.map(shortcut => {
              const isActive = currentFolderPath === shortcut.path;
              return (
                <div key={shortcut.path} className="shortcut-row">
                  <button
                    className={`shortcut ${isActive ? 'active' : ''}`}
                    title={`Go to ${shortcut.path}`}
                    aria-current={isActive ? 'true' : undefined}
                    onClick={() => handleShortcutClick(shortcut)}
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

