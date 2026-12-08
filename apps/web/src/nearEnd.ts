import { useEffect, useRef } from "react";

/** How close (px) a list's loading edge may come to the viewport before its next page loads. */
const MARGIN = 600;

/**
 * Loads a list's next older page when the list's older edge (its end for newest-first lists, its
 * start for oldest-first ones) is scrolled near the viewport, or when its section opens. Adds no
 * element and no control: the ref goes on the list's existing container. `load` is undefined
 * when nothing older remains.
 */
export function useLoadNearEnd<T extends HTMLElement>(
  load: (() => void) | undefined,
  edge: "end" | "start",
  /** Re-checks after each page arrives (e.g. the number of rows loaded). */
  loaded: number,
) {
  const ref = useRef<T | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check once rows arrive
  useEffect(() => {
    if (!load || typeof document === "undefined") return;
    const check = () => {
      const element = ref.current;
      // Hidden (a closed section) or gone: nothing to scroll near.
      if (!element || element.getClientRects().length === 0) return;
      const box = element.getBoundingClientRect();
      const near = edge === "end" ? box.bottom < window.innerHeight + MARGIN : box.top > -MARGIN;
      if (near) load();
    };
    check();
    document.addEventListener("scroll", check, { capture: true, passive: true });
    document.addEventListener("toggle", check, true);
    return () => {
      document.removeEventListener("scroll", check, { capture: true });
      document.removeEventListener("toggle", check, true);
    };
  }, [load, edge, loaded]);
  return ref;
}
