import type { PointerEvent as ReactPointerEvent } from 'react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    clamp,
    DEFAULT_BUBBLE_SIZE,
    getImageDimensions,
    MAX_BUBBLE_SIZE,
    MIN_BUBBLE_SIZE,
    useStore,
} from './store';
import { FileSystemItem } from './types';

interface BubbleProps {
    item: FileSystemItem;
}

type InteractionMode = 'idle' | 'dragging' | 'resizing';

interface InteractionState {
    mode: InteractionMode;
    pointerId: number | null;
    startX: number;
    startY: number;
    originalX: number;
    originalY: number;
    originalWidth: number;
    originalHeight: number;
    didDrag: boolean;
}

export default function Bubble({ item }: BubbleProps) {
    // Store subscriptions & actions
    const isSelected = useStore(state => state.selectedPaths.includes(item.path)); // Root <article> className ('selected')
    const updateItemPosition = useStore(state => state.updateItemPosition); // attachWindowListeners (dragging) and finishInteraction (Escape restore)
    const updateItemSize = useStore(state => state.updateItemSize); // attachWindowListeners (resizing) and finishInteraction (Escape restore)
    const setItemAspectRatio = useStore(state => state.setItemAspectRatio); // handleImageLoad
    const setSelectedPaths = useStore(state => state.setSelectedPaths); // finishInteraction (click), handlePointerDownCard, handlePointerDownBubble
    const toggleSelectItem = useStore(state => state.toggleSelectItem); // handlePointerDownCard (Shift/Cmd/Ctrl+click)
    const requestFocusOnItems = useStore(state => state.requestFocusOnItems); // handlePointerDownBubble (middle-click)
    const navigateInto = useStore(state => state.navigateInto); // handleDoubleClick (folders)

    // Local UI state
    // Base64 data URL fetched via IPC so image bubbles render without renderer fs access.
    const [imgSrc, setImgSrc] = useState<string>('');
    // Preview snippet (or empty-file fallback) rendered inside text bubbles.
    const [textContent, setTextContent] = useState<string>('');
    // Active pointer gesture for toggling dragging/resizing styles; mutable coordinates live in interactionRef to avoid re-renders on every move.
    const [interactionMode, setInteractionMode] = useState<InteractionMode>('idle');

    const isDragging = interactionMode === 'dragging';
    const isResizing = interactionMode === 'resizing';

    const cardRef = useRef<HTMLDivElement>(null);
    const aspectRatioRef = useRef<number | null>(item.aspectRatio ?? null);
    const itemPathRef = useRef(item.path);
    itemPathRef.current = item.path;
    const itemTypeRef = useRef(item.type);
    itemTypeRef.current = item.type;
    if (item.aspectRatio !== undefined) {
        aspectRatioRef.current = item.aspectRatio;
    }

    const interactionRef = useRef<InteractionState>({
        mode: 'idle',
        pointerId: null,
        startX: 0,
        startY: 0,
        originalX: 0,
        originalY: 0,
        originalWidth: 0,
        originalHeight: 0,
        didDrag: false,
    });
    const removeWindowListenersRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        let mounted = true;
        if (item.type === 'image') {
            window.api.readImage(item.path).then((src: string) => {
                if (mounted) setImgSrc(src);
            });
        } else if (item.type === 'text') {
            if (item.preview) {
                setTextContent(item.preview);
            } else {
                setTextContent("(empty text file)");
            }
        }
        return () => { mounted = false; };
    }, [item.path, item.type, item.preview]);

    const releaseCapture = useCallback((pointerId: number | null) => {
        const card = cardRef.current;
        if (!card || pointerId === null) return;
        try {
            if (card.hasPointerCapture(pointerId)) {
                card.releasePointerCapture(pointerId);
            }
        } catch {
            // Capture may already have been released by the browser.
        }
    }, []);

    const detachWindowListeners = useCallback(() => {
        if (removeWindowListenersRef.current) {
            removeWindowListenersRef.current();
            removeWindowListenersRef.current = null;
        }
    }, []);

    const finishInteraction = useCallback((options?: {
        pointerId?: number;
        isClickSelection?: boolean;
        restoreOriginal?: boolean;
    }) => {
        const current = interactionRef.current;
        if (current.mode === 'idle') return;
        if (options?.pointerId !== undefined && current.pointerId !== null && options.pointerId !== current.pointerId) {
            return;
        }

        const { mode, pointerId, didDrag, originalX, originalY, originalWidth, originalHeight } = current;
        const path = itemPathRef.current;

        // Reset ref before releasing capture/listeners so re-entrant lostpointercapture is a no-op.
        current.mode = 'idle';
        current.pointerId = null;
        current.didDrag = false;

        detachWindowListeners();
        releaseCapture(pointerId);
        setInteractionMode('idle');

        if (options?.restoreOriginal) {
            if (mode === 'dragging') {
                updateItemPosition(path, originalX, originalY);
            } else if (mode === 'resizing') {
                updateItemSize(path, originalWidth, originalHeight);
            }
        } else if (options?.isClickSelection && mode === 'dragging' && !didDrag) {
            setSelectedPaths([path]);
        }
    }, [detachWindowListeners, releaseCapture, setSelectedPaths, updateItemPosition, updateItemSize]);

    const attachWindowListeners = useCallback(() => {
        detachWindowListeners();

        const handleWindowPointerMove = (e: globalThis.PointerEvent) => {
            const current = interactionRef.current;
            if (current.mode === 'idle' || current.pointerId !== e.pointerId) return;

            if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
                finishInteraction({ pointerId: e.pointerId });
                return;
            }

            const { zoom, currentItems } = useStore.getState();
            const path = itemPathRef.current;
            const rawDx = e.clientX - current.startX;
            const rawDy = e.clientY - current.startY;
            const dx = rawDx / zoom;
            const dy = rawDy / zoom;

            if (current.mode === 'dragging') {
                if (!current.didDrag && Math.hypot(rawDx, rawDy) > 3) {
                    current.didDrag = true;
                }
                updateItemPosition(path, current.originalX + dx, current.originalY + dy);
                return;
            }

            const latestItem = currentItems.find(entry => entry.path === path);
            const ratio = latestItem?.aspectRatio ?? aspectRatioRef.current;
            const { originalWidth, originalHeight } = current;

            if (itemTypeRef.current === 'image' && ratio && Number.isFinite(ratio) && ratio > 0) {
                // Project drag delta onto the card's diagonal so scaling tracks smoothly along any direction.
                const denom = originalWidth * originalWidth + originalHeight * originalHeight;
                const scale = denom > 0 ? 1 + (dx * originalWidth + dy * originalHeight) / denom : 1;
                const originalMajor = Math.max(originalWidth, originalHeight);
                const { width, height } = getImageDimensions(ratio, originalMajor * scale);
                updateItemSize(path, width, height);
                return;
            }

            updateItemSize(
                path,
                clamp(originalWidth + dx, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE),
                clamp(originalHeight + dy, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE)
            );
        };

        const handleWindowPointerUp = (e: globalThis.PointerEvent) => {
            finishInteraction({ pointerId: e.pointerId, isClickSelection: true });
        };

        const handleWindowPointerCancel = (e: globalThis.PointerEvent) => {
            finishInteraction({ pointerId: e.pointerId });
        };

        const handleWindowBlur = () => {
            finishInteraction();
        };

        const handleVisibilityChange = () => {
            if (document.hidden) finishInteraction();
        };

        const handleWindowContextMenu = () => {
            finishInteraction();
        };

        const handleWindowKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                finishInteraction({ restoreOriginal: true });
            }
        };

        window.addEventListener('pointermove', handleWindowPointerMove);
        window.addEventListener('pointerup', handleWindowPointerUp);
        window.addEventListener('pointercancel', handleWindowPointerCancel);
        window.addEventListener('blur', handleWindowBlur);
        window.addEventListener('contextmenu', handleWindowContextMenu);
        window.addEventListener('keydown', handleWindowKeyDown);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        removeWindowListenersRef.current = () => {
            window.removeEventListener('pointermove', handleWindowPointerMove);
            window.removeEventListener('pointerup', handleWindowPointerUp);
            window.removeEventListener('pointercancel', handleWindowPointerCancel);
            window.removeEventListener('blur', handleWindowBlur);
            window.removeEventListener('contextmenu', handleWindowContextMenu);
            window.removeEventListener('keydown', handleWindowKeyDown);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [detachWindowListeners, finishInteraction, updateItemPosition, updateItemSize]);

    useEffect(() => {
        return () => {
            detachWindowListeners();
            releaseCapture(interactionRef.current.pointerId);
            interactionRef.current.mode = 'idle';
            interactionRef.current.pointerId = null;
        };
    }, [detachWindowListeners, releaseCapture]);

    const startInteraction = (mode: Exclude<InteractionMode, 'idle'>, e: ReactPointerEvent<HTMLElement>) => {
        const card = cardRef.current;
        if (!card) return;

        if (interactionRef.current.mode !== 'idle') {
            finishInteraction();
        }

        interactionRef.current = {
            mode,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originalX: item.x || 0,
            originalY: item.y || 0,
            originalWidth: item.width || DEFAULT_BUBBLE_SIZE,
            originalHeight: item.height || DEFAULT_BUBBLE_SIZE,
            didDrag: false,
        };

        try {
            card.setPointerCapture(e.pointerId);
        } catch {
            // Window listeners still drive and terminate the interaction cleanly if capture fails.
        }

        attachWindowListeners();
        setInteractionMode(mode);
    };

    const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
        const { naturalWidth, naturalHeight } = e.currentTarget;
        if (naturalWidth <= 0 || naturalHeight <= 0) return;

        const ratio = naturalWidth / naturalHeight;
        aspectRatioRef.current = ratio;
        setItemAspectRatio(item.path, ratio);
    };

    const handlePointerDownCard = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement).classList.contains('resize')) return;
        e.preventDefault();

        if (e.shiftKey || e.metaKey || e.ctrlKey) {
            toggleSelectItem(item.path);
            return;
        }

        if (!useStore.getState().selectedPaths.includes(item.path)) {
            setSelectedPaths([item.path]);
        }

        startInteraction('dragging', e);
    };

    const handlePointerDownResize = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();

        startInteraction('resizing', e);
    };

    const handleLostPointerCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
        finishInteraction({ pointerId: e.pointerId });
    };

    const handleDoubleClick = async (e: React.MouseEvent<HTMLElement>) => {
        if ((e.target as HTMLElement).classList.contains('resize')) return;
        if (item.type === "folder") {
            navigateInto(item);
        } else {
            await window.api.openPath(item.path);
        }
    };

    const handlePointerDownBubble = (e: ReactPointerEvent<HTMLElement>) => {
        // Button 1 is the middle mouse button (0 = primary/left, 1 = middle, 2 = secondary/right).
        if (!(e.button == 1 || e.button == 2)) return;
        e.preventDefault();
        e.stopPropagation();

        const currentSelected = useStore.getState().selectedPaths;
        const targetPaths = currentSelected.includes(item.path)
            ? currentSelected
            : [item.path];

        if (!currentSelected.includes(item.path)) {
            setSelectedPaths(targetPaths);
        }
        requestFocusOnItems(targetPaths);
    };

    const handleAuxClickBubble = (e: React.MouseEvent<HTMLElement>) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
    };

    return (
        <article
            className={`bubble ${item.type} ${isDragging ? 'dragging' : ''} ${isSelected ? 'selected' : ''}`}
            data-bubble-path={item.path}
            title="Click to select • Shift/Cmd+click to multi-select • middle-click to focus • double-click to open"
            style={{ left: item.x || 0, top: item.y || 0 }}
            onPointerDown={handlePointerDownBubble}
            onAuxClick={handleAuxClickBubble}
            onDoubleClick={handleDoubleClick}
            
        >
            <div
                ref={cardRef}
                className={`card ${isResizing ? 'resizing' : ''}`}
                style={{ width: item.width || DEFAULT_BUBBLE_SIZE, height: item.height || DEFAULT_BUBBLE_SIZE }}
                onPointerDown={handlePointerDownCard}
                onLostPointerCapture={handleLostPointerCapture}
            >
                <div className="card-content">
                    {item.type === 'image' && imgSrc && <img src={imgSrc} alt={item.name} onLoad={handleImageLoad} />}
                    {item.type === 'text' && <div className="text-preview">{textContent}</div>}
                    {item.type === 'folder' && <div className="folder-icon">📁</div>}
                    {item.type !== 'image' && item.type !== 'text' && item.type !== 'folder' && <div className="other-icon">📦</div>}
                </div>
                <div
                    className="resize"
                    title="Resize"
                    onPointerDown={handlePointerDownResize}
                />
            </div>
            <div className="name">{item.name}</div>
        </article>
    );
}

