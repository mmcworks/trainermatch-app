"use client";

import React, { useState, useRef } from "react";
import { RefreshCw, ArrowDown } from "lucide-react";

interface PullToRefreshProps {
  onRefresh: () => Promise<void> | void;
  children: React.ReactNode;
  className?: string;
}

const PULL_THRESHOLD = 56;
const MAX_PULL = 88;

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  onRefresh,
  children,
  className = ""
}) => {
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const startYRef = useRef<number | null>(null);
  const startXRef = useRef<number | null>(null);
  const isPullingRef = useRef(false);

  const handleTouchStart = (e: React.TouchEvent) => {
    if (isRefreshing || e.touches.length !== 1) return;
    if (typeof window !== "undefined" && window.scrollY > 2) return;
    startYRef.current = e.touches[0].clientY;
    startXRef.current = e.touches[0].clientX;
    isPullingRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (isRefreshing || startYRef.current === null || startXRef.current === null) return;
    if (typeof window !== "undefined" && window.scrollY > 2) {
      startYRef.current = null;
      setPullDistance(0);
      return;
    }

    const deltaY = e.touches[0].clientY - startYRef.current;
    const deltaX = e.touches[0].clientX - startXRef.current;

    // Ignora gestos horizontais (ex: calendário horizontal ou filtros)
    if (!isPullingRef.current && Math.abs(deltaX) > Math.abs(deltaY)) {
      startYRef.current = null;
      return;
    }

    if (deltaY > 8) {
      isPullingRef.current = true;
      const damped = Math.min(MAX_PULL, deltaY * 0.45);
      setPullDistance(damped);
    } else if (deltaY <= 0) {
      setPullDistance(0);
    }
  };

  const handleTouchEnd = async () => {
    if (startYRef.current === null) return;
    startYRef.current = null;
    startXRef.current = null;

    if (pullDistance >= PULL_THRESHOLD && !isRefreshing) {
      setIsRefreshing(true);
      setPullDistance(48);
      try {
        await onRefresh();
      } finally {
        setTimeout(() => {
          setIsRefreshing(false);
          setPullDistance(0);
        }, 300);
      }
    } else {
      setPullDistance(0);
    }
    isPullingRef.current = false;
  };

  const showIndicator = pullDistance > 6 || isRefreshing;
  const isReady = pullDistance >= PULL_THRESHOLD;

  return (
    <div
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      className={`relative ${className}`}
    >
      {showIndicator && (
        <div
          style={{ height: `${pullDistance}px` }}
          className="flex items-center justify-center overflow-hidden transition-[height] duration-150 ease-out"
        >
          <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-card dark:bg-navy-800 border border-slate-200 dark:border-slate-700 shadow-sm text-[11px] font-bold text-primary">
            {isRefreshing ? (
              <>
                <RefreshCw size={13} className="animate-spin" />
                <span>Atualizando...</span>
              </>
            ) : (
              <>
                <ArrowDown
                  size={13}
                  className={`transition-transform duration-150 ${isReady ? "rotate-180" : ""}`}
                />
                <span>{isReady ? "Solte para atualizar" : "Puxe para atualizar"}</span>
              </>
            )}
          </div>
        </div>
      )}
      {children}
    </div>
  );
};
