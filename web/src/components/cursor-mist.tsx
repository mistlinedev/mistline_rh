"use client";

import { useEffect, useRef } from "react";

interface Puff {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r0: number;
  r1: number;
  age: number;
  life: number;
  alpha: number;
}

const MAX_PUFFS = 160;

/**
 * Mist stirred by a moving pointer. Puffs are left behind along the path the pointer just took
 * (never at the pointer itself), keep only a little of its motion, then swell and fade in about two
 * seconds. A still pointer makes none. Mouse and pen only, off under reduced motion, and the loop
 * stops as soon as the last puff is gone.
 */
export function CursorMist() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!window.matchMedia("(pointer: fine)").matches || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;

    const sprite = document.createElement("canvas");
    sprite.width = sprite.height = 128;
    const g = sprite.getContext("2d")!;
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, "rgba(214,221,217,1)");
    grad.addColorStop(0.45, "rgba(214,221,217,.32)");
    grad.addColorStop(1, "rgba(214,221,217,0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);

    const puffs: Puff[] = [];
    let raf = 0;
    let running = false;
    let last = 0;
    let lx = -1, ly = -1, lt = 0;

    function size() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cv!.width = Math.round(window.innerWidth * dpr);
      cv!.height = Math.round(window.innerHeight * dpr);
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function frame(now: number) {
      const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
      last = now;
      ctx!.clearRect(0, 0, window.innerWidth, window.innerHeight);
      for (let i = puffs.length - 1; i >= 0; i--) {
        const p = puffs[i];
        p.age += dt;
        if (p.age >= p.life) {
          puffs.splice(i, 1);
          continue;
        }
        const k = p.age / p.life;
        p.x += p.vx * dt * 60;
        p.y += p.vy * dt * 60;
        p.vx *= 0.9;
        p.vy = p.vy * 0.9 - 0.003;
        const r = p.r0 + (p.r1 - p.r0) * (1 - (1 - k) * (1 - k));
        ctx!.globalAlpha = p.alpha * (k < 0.18 ? k / 0.18 : (1 - k) / 0.82);
        ctx!.drawImage(sprite, p.x - r, p.y - r, r * 2, r * 2);
      }
      ctx!.globalAlpha = 1;
      if (puffs.length) raf = requestAnimationFrame(frame);
      else running = false;
    }

    function onMove(e: PointerEvent) {
      if (e.pointerType === "touch") return;
      const now = performance.now();
      if (lx < 0 || now - lt > 120) {
        lx = e.clientX;
        ly = e.clientY;
        lt = now;
        return;
      }
      const dx = e.clientX - lx, dy = e.clientY - ly;
      const dist = Math.hypot(dx, dy);
      const steps = Math.min(4, Math.floor(dist / 10));
      if (!steps) return;
      const ms = Math.max(8, now - lt);
      // Spawn on the stretch already travelled, so the mist stays behind the pointer.
      for (let s = 0; s < steps; s++) {
        const f = s / steps;
        puffs.push({
          x: lx + dx * f + (Math.random() - 0.5) * 14,
          y: ly + dy * f + (Math.random() - 0.5) * 14,
          vx: (dx / ms) * 0.25 + (Math.random() - 0.5) * 0.3,
          vy: (dy / ms) * 0.25 + (Math.random() - 0.5) * 0.3 - 0.06,
          r0: 16 + Math.random() * 12,
          r1: 70 + Math.random() * 80,
          age: 0,
          life: 1.6 + Math.random() * 1.2,
          alpha: 0.04 + Math.random() * 0.035,
        });
      }
      if (puffs.length > MAX_PUFFS) puffs.splice(0, puffs.length - MAX_PUFFS);
      lx = e.clientX;
      ly = e.clientY;
      lt = now;
      if (!running) {
        running = true;
        last = now;
        raf = requestAnimationFrame(frame);
      }
    }

    size();
    window.addEventListener("resize", size);
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", size);
      window.removeEventListener("pointermove", onMove);
    };
  }, []);

  return <canvas ref={ref} aria-hidden="true" className="pointer-events-none fixed inset-0 z-40 h-full w-full mix-blend-screen" />;
}
