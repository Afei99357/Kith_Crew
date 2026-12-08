import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { createPortal } from "react-dom";

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Where an ⓘ bubble goes, in window coordinates: below the ⓘ when it fits, else above, else on
 * the roomier side with a height it can scroll within; never past the window's edges.
 */
export function placeBubble(
  anchor: Box,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  align: "start" | "end" = "start",
): { top: number; left: number; maxHeight: number | null } {
  const gap = 8;
  const margin = 8;
  const wanted = align === "end" ? anchor.right + 8 - size.width : anchor.left - 8;
  const left = Math.max(margin, Math.min(wanted, viewport.width - size.width - margin));
  const below = viewport.height - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  if (size.height <= below) return { top: anchor.bottom + gap, left, maxHeight: null };
  if (size.height <= above) return { top: anchor.top - gap - size.height, left, maxHeight: null };
  return below >= above
    ? { top: anchor.bottom + gap, left, maxHeight: Math.max(0, below) }
    : { top: margin, left, maxHeight: Math.max(0, above) };
}

/**
 * Keeps an open bubble placed next to its ⓘ, following scrolling and resizing. The bubble is drawn
 * outside any dialog or scrolling panel (see `createPortal`), so nothing cuts it off.
 */
export function useBubblePlacement(
  open: boolean,
  anchor: RefObject<HTMLElement | null>,
  bubble: RefObject<HTMLElement | null>,
  align: "start" | "end" = "start",
): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", top: 0, left: 0 });
  useLayoutEffect(() => {
    if (!open) {
      setStyle({ visibility: "hidden", top: 0, left: 0 });
      return;
    }
    const place = () => {
      const target = anchor.current;
      const element = bubble.current;
      if (!target || !element) return;
      // Measure at natural height before placing.
      element.style.maxHeight = "";
      const spot = placeBubble(
        target.getBoundingClientRect(),
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        align,
      );
      setStyle({
        top: spot.top,
        left: spot.left,
        ...(spot.maxHeight !== null ? { maxHeight: spot.maxHeight, overflowY: "auto" } : {}),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, anchor, bubble, align]);
  return style;
}

/** Draws a bubble at the top of the page; inline where there is no page (rendering on a server). */
export function onTopOfPage(bubble: ReactNode): ReactNode {
  return typeof document === "undefined" ? bubble : createPortal(bubble, document.body);
}
