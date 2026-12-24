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
import { FileSystemItem, LodTier } from './types';

const TIER_ORDER: LodTier[] = ['256', '512', '1024', 'full'];
const TIER_MAX_PX: Record<LodTier, number> = {
    '256': 256,
    '512': 512,
    '1024': 1024,
    full: Infinity,
};
const LOD_HYSTERESIS = 0.8; // 20% deadband before stepping down to prevent thrashing.
const ASPECT_RATIO_EPSILON = 0.01;
const LOW_DETAIL_ZOOM_THRESHOLD = 0.3; // Hide text and simplify thumbnails below 30% zoom.

function pickLodTier(renderedPx: number, current: LodTier | null): LodTier {
    let ideal: LodTier = 'full';
    for (const tier of TIER_ORDER) {
        if (renderedPx <= TIER_MAX_PX[tier]) {
            ideal = tier;
            break;
        }
    }
    if (!current) return ideal;
    const idealIdx = TIER_ORDER.indexOf(ideal);
    let curIdx = TIER_ORDER.indexOf(current);
    if (idealIdx >= curIdx) return ideal;
    while (curIdx > idealIdx && renderedPx < TIER_MAX_PX[TIER_ORDER[curIdx - 1]] * LOD_HYSTERESIS) {
        curIdx--;
    }
    return TIER_ORDER[curIdx];
}

interface BubbleProps {
    item: FileSystemItem;
}

type InteractionMode = 'idle' | 'dragging' | 'resizing';

interface DragItemSnapshot {
    path: string;
    x: number;
    y: number;
}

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
    dragItems: DragItemSnapshot[];
}

export default function Bubble({ item }: BubbleProps) {
    const lowerPath = item.path.toLowerCase();
    const isApp = item.type === 'app';
    const isThumbnailItem = item.type === 'image' || isApp;
    const isKra = item.type === 'image' && lowerPath.endsWith('.kra');
    const isPassthroughImage =
        item.type === 'image' && (lowerPath.endsWith('.svg') || lowerPath.endsWith('.gif'));

    // Store subscriptions & actions
    const isSelected = useStore(state => state.selectedPaths.includes(item.path)); // Root <article> className ('selected')
    const isLowDetail = useStore(state => state.zoom < LOW_DETAIL_ZOOM_THRESHOLD); // Root <article> className ('low-detail'); boolean selector only re-renders on threshold crossings.
    const settledZoom = useStore(state => (isThumbnailItem && !isPassthroughImage ? state.settledZoom : 1));
    const updateItemPosition = useStore(state => state.updateItemPosition); // attachWindowListeners (dragging) and finishInteraction (Escape restore)
    const updateItemsPositions = useStore(state => state.updateItemsPositions); // attachWindowListeners (group dragging) and finishInteraction (Escape restore)
    const updateItemSize = useStore(state => state.updateItemSize); // attachWindowListeners (resizing) and finishInteraction (Escape restore)
    const setItemAspectRatio = useStore(state => state.setItemAspectRatio); // handleImageLoad
    const setSelectedPaths = useStore(state => state.setSelectedPaths); // finishInteraction (click), handlePointerDownCard, handlePointerDownBubble
    const toggleSelectItem = useStore(state => state.toggleSelectItem); // handlePointerDownCard (Shift/Cmd/Ctrl+click)
    const requestFocusOnItems = useStore(state => state.requestFocusOnItems); // handlePointerDownBubble (middle-click)
    const navigateInto = useStore(state => state.navigateInto); // handleDoubleClick (folders)

    // Local UI state
    // Currently rendered bubble-media:// URL (kept visible while a new LOD tier decodes in the background).
    const [displayedSrc, setDisplayedSrc] = useState<string>('');
    const [loadError, setLoadError] = useState<boolean>(false);
    // Preview snippet (or empty-file fallback) rendered inside text bubbles.
    const [textContent, setTextContent] = useState<string>('');
    // Active pointer gesture for toggling dragging/resizing styles; mutable coordinates live in interactionRef to avoid re-renders on every move.
    const [interactionMode, setInteractionMode] = useState<InteractionMode>('idle');

    const isDragging = interactionMode === 'dragging';
    const isResizing = interactionMode === 'resizing';

    const cardRef = useRef<HTMLDivElement>(null);
    const currentTierRef = useRef<LodTier | null>(null);
    const displayedSrcRef = useRef<string>('');
    const aspectRatioRef = useRef<number | null>(item.aspectRatio ?? null);
    const itemPathRef = useRef(item.path);
    const pathChanged = itemPathRef.current !== item.path;
    if (pathChanged) {
        currentTierRef.current = null;
        displayedSrcRef.current = '';
    }
    itemPathRef.current = item.path;
    const itemTypeRef = useRef(item.type);
    itemTypeRef.current = item.type;
    if (item.aspectRatio !== undefined) {
        aspectRatioRef.current = item.aspectRatio;
    }

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const renderedPx =
        Math.max(item.width || DEFAULT_BUBBLE_SIZE, item.height || DEFAULT_BUBBLE_SIZE) *
        settledZoom *
        dpr;
    const targetTier: LodTier | null =
        !isThumbnailItem
            ? null
            : isPassthroughImage
                ? 'full'
                : pickLodTier(renderedPx, currentTierRef.current);
    const targetSrc =
        isThumbnailItem && targetTier
            ? window.api.getMediaUrl(item.path, targetTier, item.version)
            : '';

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
        dragItems: [],
    });
    const removeWindowListenersRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        if (item.type === 'text') {
            setTextContent(item.preview || '(empty text file)');
            return;
        }
        if (!isThumbnailItem || !targetSrc || !targetTier) {
            displayedSrcRef.current = '';
            setDisplayedSrc('');
            setLoadError(false);
            return;
        }

        currentTierRef.current = targetTier;

        // First load paints directly so the browser handles it immediately (and triggers onError on broken files).
        if (!displayedSrcRef.current) {
            displayedSrcRef.current = targetSrc;
            setDisplayedSrc(targetSrc);
            setLoadError(false);
            return;
        }

        if (targetSrc === displayedSrcRef.current) return;

        let cancelled = false;
        const probe = new Image();
        probe.src = targetSrc;

        const commit = () => {
            if (cancelled) return;
            displayedSrcRef.current = targetSrc;
            setDisplayedSrc(targetSrc);
            setLoadError(false);
        };

        if (typeof probe.decode === 'function') {
            probe.decode().then(commit).catch(() => {
                if (cancelled) return;
                if (probe.complete && probe.naturalWidth > 0) {
                    commit();
                }
            });
        } else {
            probe.onload = commit;
        }

        return () => {
            cancelled = true;
        };
    }, [item.type, item.preview, isThumbnailItem, targetSrc, targetTier]);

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

        const { mode, pointerId, didDrag, originalX, originalY, originalWidth, originalHeight, dragItems } = current;
        const path = itemPathRef.current;

        // Reset ref before releasing capture/listeners so re-entrant lostpointercapture is a no-op.
        current.mode = 'idle';
        current.pointerId = null;
        current.didDrag = false;
        current.dragItems = [];

        detachWindowListeners();
        releaseCapture(pointerId);
        setInteractionMode('idle');

        if (options?.restoreOriginal) {
            if (mode === 'dragging') {
                if (dragItems.length > 1) {
                    updateItemsPositions(dragItems);
                } else {
                    updateItemPosition(path, originalX, originalY);
                }
            } else if (mode === 'resizing') {
                updateItemSize(path, originalWidth, originalHeight);
            }
        } else if (options?.isClickSelection && mode === 'dragging' && !didDrag) {
            setSelectedPaths([path]);
        }
    }, [detachWindowListeners, releaseCapture, setSelectedPaths, updateItemPosition, updateItemsPositions, updateItemSize]);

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
                if (current.dragItems.length > 1) {
                    updateItemsPositions(
                        current.dragItems.map(entry => ({
                            path: entry.path,
                            x: entry.x + dx,
                            y: entry.y + dy,
                        }))
                    );
                } else {
                    updateItemPosition(path, current.originalX + dx, current.originalY + dy);
                }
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
    }, [detachWindowListeners, finishInteraction, updateItemPosition, updateItemsPositions, updateItemSize]);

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

        const { selectedPaths, currentItems } = useStore.getState();
        const selectedSet = new Set(selectedPaths);
        const dragItems = mode === 'dragging' && selectedSet.has(item.path)
            ? currentItems
                .filter(entry => selectedSet.has(entry.path))
                .map(entry => ({ path: entry.path, x: entry.x || 0, y: entry.y || 0 }))
            : [{ path: item.path, x: item.x || 0, y: item.y || 0 }];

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
            dragItems,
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

        setLoadError(false);
        const ratio = naturalWidth / naturalHeight;
        const previousRatio = aspectRatioRef.current;
        if (previousRatio !== null && Math.abs(ratio - previousRatio) <= ASPECT_RATIO_EPSILON) {
            return;
        }
        aspectRatioRef.current = ratio;
        setItemAspectRatio(item.path, ratio);
    };

    const handleImageError = () => {
        setLoadError(true);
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

    const hasThumbnail = isThumbnailItem && !loadError && Boolean(displayedSrc);

    return (
        <article
            className={`bubble ${item.type} ${isKra ? 'kra' : ''} ${isDragging ? 'dragging' : ''} ${isSelected ? 'selected' : ''} ${isLowDetail ? 'low-detail' : ''}`}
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
                <div className={`card-content ${hasThumbnail ? 'has-thumbnail' : ''}`}>
                    {hasThumbnail && (
                        <img
                            src={displayedSrc}
                            alt={item.name}
                            onLoad={item.type === 'image' ? handleImageLoad : () => setLoadError(false)}
                            onError={handleImageError}
                        />
                    )}
                    {item.type === 'image' && loadError && <div className="other-icon">{isKra ? '🎨' : '🖼️'}</div>}
                    {isApp && loadError && <div className="other-icon">📦</div>}
                    {item.type === 'text' && <div className="text-preview">{textContent}</div>}
                    {item.type === 'folder' && <div className="folder-icon">📁</div>}
                    {!isThumbnailItem && item.type !== 'text' && item.type !== 'folder' && <div className="other-icon">📦</div>}
                </div>
                {isKra && <span className="kra-badge">KRA</span>}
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

