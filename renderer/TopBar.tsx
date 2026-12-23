import React, { useEffect, useMemo, useRef } from 'react';
import { buildPathStack } from './paths';
import { useStore } from './store';

export default function TopBar() {
    const currentPath = useStore(state => state.currentPath);
    const openFolder = useStore(state => state.openFolder);
    const triggerResetLayout = useStore(state => state.triggerResetLayout);
    const breadcrumbsRef = useRef<HTMLDivElement>(null);

    const stack = useMemo(
        () => (currentPath ? buildPathStack(currentPath) : []),
        [currentPath]
    );

    useEffect(() => {
        const container = breadcrumbsRef.current;
        if (container) {
            container.scrollLeft = container.scrollWidth;
        }
    }, [currentPath]);

    const handleCrumbClick = async (targetPath: string) => {
        try {
            await openFolder(targetPath);
        } catch (error) {
            console.error(error);
            alert('Unable to open that folder.');
        }
    };

    return (
        <header className="topbar">
            <div ref={breadcrumbsRef} className="breadcrumbs">
                {stack.map((entry, index) => (
                    <React.Fragment key={entry.path}>
                        <button
                            className={`crumb ${index === stack.length - 1 ? 'active' : ''}`}
                            title={entry.path}
                            onClick={() => handleCrumbClick(entry.path)}
                        >
                            {entry.name}
                        </button>
                        {index < stack.length - 1 && entry.name !== '/' && <span className="slash"> / </span>}
                    </React.Fragment>
                ))}
            </div>
            <div className='topbar-actions'>
                <button className='action-button' onClick={triggerResetLayout}>
                    Reset
                </button>
                <div className="drop-hint">Drop files anywhere</div>
            </div>
        </header>
    );
}

