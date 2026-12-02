"use client";

import { useEffect, useState } from "react";

/** True once the page has scrolled past the header. From 1024 px the header then hides and its nav and wallet move into the rail. */
export function useDocked(threshold = 80) {
  const [docked, setDocked] = useState(false);
  useEffect(() => {
    const on = () => setDocked(window.scrollY > threshold);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, [threshold]);
  return docked;
}
