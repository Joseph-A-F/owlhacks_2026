import type { PointerEvent } from 'react';
import React, { useEffect, useRef, useState } from 'react';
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

export default function Bubble({ item }: BubbleProps) {
    const zoom = useStore(state => state.zoom);
    const isSelected = useStore(state => state.selectedPaths.includes(item.path));
    const updateItemPosition = useStore(state => state.updateItemPosition);
    const updateItemSize = useStore(state => state.updateItemSize);
    const setItemAspectRatio = useStore(state => state.setItemAspectRatio);
    const setSelectedPaths = useStore(state => state.setSelectedPaths);
    const toggleSelectItem = useStore(state => state.toggleSelectItem);
    const requestFocusOnItems = useStore(state => state.requestFocusOnItems);
    const navigateInto = useStore(state => state.navigateInto);

    const [imgSrc, setImgSrc] = useState<string>('');
    const [textContent, setTextContent] = useState<string>('');

    const [isDragging, setIsDragging] = useState(false);
    const [isResizing, setIsResizing] = useState(false);

    const aspectRatioRef = useRef<number | null>(item.aspectRatio ?? null);
    const didDragRef = useRef(false);
    const dragStart = useRef({ x: 0, y: 0, originalX: 0, originalY: 0, originalWidth: 0, originalHeight: 0 });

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

    const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
        const { naturalWidth, naturalHeight } = e.currentTarget;
        if (naturalWidth <= 0 || naturalHeight <= 0) return;

        const ratio = naturalWidth / naturalHeight;
        aspectRatioRef.current = ratio;
        setItemAspectRatio(item.path, ratio);
    };

    const handlePointerDownCard = (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement).classList.contains('resize')) return;
        e.preventDefault();

        if (e.shiftKey || e.metaKey || e.ctrlKey) {
            toggleSelectItem(item.path);
            return;
        }

        if (!useStore.getState().selectedPaths.includes(item.path)) {
            setSelectedPaths([item.path]);
        }

        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        didDragRef.current = false;
        dragStart.current = {
            x: e.clientX,
            y: e.clientY,
            originalX: item.x || 0,
            originalY: item.y || 0,
            originalWidth: 0,
            originalHeight: 0
        };
        setIsDragging(true);
    };

    const handlePointerMoveCard = (e: PointerEvent<HTMLDivElement>) => {
        if (isDragging) {
            const rawDx = e.clientX - dragStart.current.x;
            const rawDy = e.clientY - dragStart.current.y;
            if (!didDragRef.current && Math.hypot(rawDx, rawDy) > 3) {
                didDragRef.current = true;
            }
            const dx = rawDx / zoom;
            const dy = rawDy / zoom;
            updateItemPosition(item.path, dragStart.current.originalX + dx, dragStart.current.originalY + dy);
        }
    };

    const handlePointerUpCard = (e: PointerEvent<HTMLDivElement>) => {
        if (isDragging) {
            setIsDragging(false);
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
            if (!didDragRef.current) {
                setSelectedPaths([item.path]);
            }
            // scheduleSave logic could be added here if needed, or rely on beforeunload/debounce
        }
    };

    const handlePointerDownResize = (e: PointerEvent<HTMLDivElement>) => {
        e.preventDefault();
        e.stopPropagation();
        const card = e.currentTarget.parentElement as HTMLElement;
        card.setPointerCapture(e.pointerId);
        dragStart.current = {
            x: e.clientX,
            y: e.clientY,
            originalX: 0,
            originalY: 0,
            originalWidth: item.width || DEFAULT_BUBBLE_SIZE,
            originalHeight: item.height || DEFAULT_BUBBLE_SIZE
        };
        setIsResizing(true);
    };

    const handlePointerMoveResize = (e: PointerEvent<HTMLDivElement>) => {
        if (!isResizing) return;

        const dx = (e.clientX - dragStart.current.x) / zoom;
        const dy = (e.clientY - dragStart.current.y) / zoom;
        const { originalWidth, originalHeight } = dragStart.current;
        const ratio = item.aspectRatio ?? aspectRatioRef.current;

        if (item.type === 'image' && ratio && Number.isFinite(ratio) && ratio > 0) {
            // Project drag delta onto the card's diagonal so scaling tracks smoothly along any direction.
            const denom = originalWidth * originalWidth + originalHeight * originalHeight;
            const scale = denom > 0 ? 1 + (dx * originalWidth + dy * originalHeight) / denom : 1;
            const originalMajor = Math.max(originalWidth, originalHeight);
            const { width, height } = getImageDimensions(ratio, originalMajor * scale);
            updateItemSize(item.path, width, height);
            return;
        }

        updateItemSize(
            item.path,
            clamp(originalWidth + dx, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE),
            clamp(originalHeight + dy, MIN_BUBBLE_SIZE, MAX_BUBBLE_SIZE)
        );
    };

    const handlePointerUpResize = (e: PointerEvent<HTMLDivElement>) => {
        if (isResizing) {
            setIsResizing(false);
            const card = e.currentTarget.parentElement as HTMLElement;
            card.releasePointerCapture(e.pointerId);
        }
    };

    const handleDoubleClick = async (e: React.MouseEvent<HTMLElement>) => {
        if ((e.target as HTMLElement).classList.contains('resize')) return;
        if (item.type === "folder") {
            navigateInto(item);
        } else {
            await window.api.openPath(item.path);
        }
    };

    const handleContextMenu = (e: React.MouseEvent<HTMLElement>) => {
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

    return (
        <article
            className={`bubble ${item.type} ${isDragging ? 'dragging' : ''} ${isSelected ? 'selected' : ''}`}
            title="Click to select • Shift/Cmd+click to multi-select • right-click to focus • double-click to open"
            style={{ left: item.x || 0, top: item.y || 0 }}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
        >
            <div
                className={`card ${isResizing ? 'resizing' : ''}`}
                style={{ width: item.width || DEFAULT_BUBBLE_SIZE, height: item.height || DEFAULT_BUBBLE_SIZE }}
                onPointerDown={handlePointerDownCard}
                onPointerMove={isDragging ? handlePointerMoveCard : isResizing ? handlePointerMoveResize : undefined}
                onPointerUp={isDragging ? handlePointerUpCard : isResizing ? handlePointerUpResize : undefined}
                onPointerCancel={isDragging ? handlePointerUpCard : isResizing ? handlePointerUpResize : undefined}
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

