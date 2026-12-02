"use client";

import { useEffect, useRef } from "react";

import { TSLA_CLOSES } from "@/lib/tsla-closes";

const PUBLIC_STOP = 332; // the dip to 327.51 on session 16 takes it out, the next close is 339.96
const PLACED = 9; // the visible stop is placed after the July drop, so only the later dip reaches it
const LOW = 343.69; // the lowest close on the misted side: a sealed stop below it was never reached
const RUN = 24; // seconds for the line to cross the hero

/**
 * The landing's backdrop, fixed behind the whole page: a lake at night under fog. In the hero, real
 * TSLA daily closes cross it: a visible stop is taken out by a dip on the open side, a sealed one is
 * never reached in the mist. The chart fades as the page scrolls, the fog banks drift with it, and
 * near the end the mist thins and the amber horizon fills out. Both stops are illustrative.
 */
export function MistScene() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    const c = cv?.getContext("2d");
    if (!cv || !c) return;
    const data = TSLA_CLOSES.closes;
    const n = data.length;
    const half = n >> 1;
    const lo = Math.min(...data);
    const hi = Math.max(...data);
    const hitI = data.findIndex((p, i) => i > PLACED && i < half && data[i - 1] > PUBLIC_STOP && p < PUBLIC_STOP);
    let lowI = half;
    for (let i = half; i < n; i++) if (data[i] < data[lowI]) lowI = i;

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mono = getComputedStyle(document.documentElement).getPropertyValue("--font-code").trim() || "monospace";
    let W = 0, H = 0, L = 0, k = 1;
    let fog: HTMLCanvasElement[] = [];
    let raf = 0, last = 0, start = performance.now();
    let pinEl: HTMLElement | null = null;
    // Every element that holds text of its own, outside the pinned section (the line is off there).
    let blocks: HTMLElement[] = [];
    let lineVis = 1;
    let collectTimer = 0;
    function collectBlocks() {
      const own = (el: Element) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
      blocks = [...document.querySelectorAll<HTMLElement>("main *, footer *")].filter((el) => own(el) && !el.closest(".lp-pin, .lp-marquee"));
      const marquee = document.querySelector<HTMLElement>(".lp-marquee");
      if (marquee) blocks.push(marquee);
    }
    const collectLater = () => (window.clearTimeout(collectTimer), (collectTimer = window.setTimeout(collectBlocks, 300)));
    const mo = new MutationObserver(collectLater);
    const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));

    function size() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      W = window.innerWidth;
      H = window.innerHeight;
      cv!.width = Math.round(W * dpr);
      cv!.height = Math.round(H * dpr);
      c!.setTransform(dpr, 0, 0, dpr, 0, 0);
      L = W >= 1024 ? 84 : 0;
      k = clamp(W / 1300, 0.62, 1);
      fog = [0, 1, 2].map((layer) => {
        const s = 256;
        const cc = document.createElement("canvas");
        cc.width = cc.height = s;
        const g = cc.getContext("2d")!;
        const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        r.addColorStop(0, `rgba(205,214,210,${0.14 - layer * 0.03})`);
        r.addColorStop(1, "rgba(205,214,210,0)");
        g.fillStyle = r;
        g.fillRect(0, 0, s, s);
        return cc;
      });
      if (reduce) draw(performance.now());
    }

    const phone = () => W < 768;
    const top = () => (phone() ? 120 : H * 0.15);
    const band = () => (phone() ? H * 0.17 : H * 0.25);
    const X = (i: number) => L + (W - L) * (0.06 + (i / (n - 1)) * 0.88);
    const Y = (p: number) => top() + (1 - (p - lo) / (hi - lo)) * band();
    const label = (t: string, x: number, y: number, col: string) => {
      c!.font = `500 ${Math.round(11 * (0.85 + 0.15 * k))}px ${mono}`;
      const w = c!.measureText(t).width;
      c!.fillStyle = col;
      c!.fillText(t, clamp(x, L + 10, W - w - 10), y);
    };

    function draw(now: number) {
      const t = reduce ? RUN + 1 : (now - start) / 1000;
      const max = document.documentElement.scrollHeight - H;
      const y = window.scrollY;
      const heroK = clamp(y / (H * 0.85));
      const end = clamp(((max > 0 ? y / max : 0) - 0.8) / 0.18);
      const horizon = H * (phone() ? 0.44 : 0.58) + H * 0.16 * heroK - H * 0.12 * end;

      const sky = c!.createLinearGradient(0, 0, 0, horizon);
      sky.addColorStop(0, "#070909");
      sky.addColorStop(1, `rgb(${19 + 10 * end},${25 + 8 * end},${24 + 6 * end})`);
      c!.fillStyle = sky;
      c!.fillRect(0, 0, W, horizon);
      const water = c!.createLinearGradient(0, horizon, 0, H);
      water.addColorStop(0, "#0d1211");
      water.addColorStop(1, "#090b0b");
      c!.fillStyle = water;
      c!.fillRect(0, horizon, W, H - horizon);

      c!.save();
      c!.translate(L + (W - L) * 0.72, horizon);
      c!.scale(1, 0.16);
      const glow = c!.createRadialGradient(0, 0, 0, 0, 0, W * (0.4 + 0.3 * end));
      glow.addColorStop(0, `rgba(232,${Math.round(200 - 30 * end)},${Math.round(170 - 80 * end)},${0.28 + 0.25 * end})`);
      glow.addColorStop(1, "rgba(230,225,214,0)");
      c!.fillStyle = glow;
      c!.fillRect(-W * 2, -W * 2, W * 4, W * 4);
      c!.restore();
      // The pinned section draws its own horizon, so the backdrop's line fades out while it is on screen.
      const pin = (pinEl ??= document.querySelector<HTMLElement>(".lp-pin"))?.getBoundingClientRect();
      const pinK = pin ? clamp(Math.min((H - pin.top) / (H * 0.5), pin.bottom / (H * 0.5))) : 0;
      // The line is fixed while the page scrolls over it, so it sinks into the mist whenever text crosses it.
      const aw = 0.5 + 0.5 * end;
      const x0 = L + (W - L) * (1 - aw);
      let clear = true;
      for (const el of blocks) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.bottom > horizon - 6 && r.top < horizon + 6 && r.right > x0) {
          clear = false;
          break;
        }
      }
      lineVis += ((clear ? 1 : 0) - lineVis) * (reduce ? 1 : 0.3);
      const lineA = (0.75 + 0.25 * end) * (1 - pinK) * lineVis;
      c!.fillStyle = `rgba(232,176,75,${lineA})`;
      c!.fillRect(x0, horizon - 0.5, (W - L) * aw, 1.2 + end);
      cv!.dataset.line = `${Math.round(horizon)},${Math.round(x0)},${lineA.toFixed(2)}`;

      c!.lineWidth = 1;
      for (let wy = horizon + 6, i = 0; wy < H; wy += 7 + i * 1.1, i++) {
        c!.strokeStyle = `rgba(200,210,206,${0.03 + 0.018 * Math.sin(i + t * 0.25)})`;
        c!.beginPath();
        for (let x = L; x <= W; x += 24) c!.lineTo(x, wy + Math.sin(x * 0.01 + t * 0.12 + i) * 0.8);
        c!.stroke();
      }

      // The chart lives in the hero and fades out as the page scrolls.
      const heroA = 1 - heroK;
      const mid = (X(half - 1) + X(half)) / 2;
      if (heroA > 0.01) {
        c!.globalAlpha = heroA;
        const head = Math.min(1, t / RUN) * (n - 1);
        const up = Math.floor(head);
        const at = (h: number) => data[Math.floor(h)] + (data[Math.min(n - 1, Math.floor(h) + 1)] - data[Math.floor(h)]) * (h - Math.floor(h));
        label("PUBLIC ORDER BOOK", X(0), top() - 30, "rgba(160,168,162,.6)");
        label("MISTLINE", mid + 14, top() - 30, "rgba(232,176,75,.7)");
        if (head >= PLACED) {
          c!.setLineDash([5, 6]);
          c!.strokeStyle = "rgba(240,138,108,.7)";
          c!.beginPath();
          c!.moveTo(X(PLACED), Y(PUBLIC_STOP));
          c!.lineTo(mid - 12, Y(PUBLIC_STOP));
          c!.stroke();
          c!.setLineDash([]);
          label(`visible stop $${PUBLIC_STOP}`, mid - 150 * k, Y(PUBLIC_STOP) + 17, "rgba(240,138,108,.9)");
        }
        c!.lineWidth = 1.6;
        c!.strokeStyle = "rgba(236,238,233,.92)";
        c!.beginPath();
        for (let i = 0; i <= up; i++) (i ? c!.lineTo(X(i), Y(data[i])) : c!.moveTo(X(i), Y(data[i])));
        if (head > up) c!.lineTo(X(head), Y(at(head)));
        c!.stroke();
        c!.fillStyle = "#eceee9";
        c!.beginPath();
        c!.arc(X(head), Y(at(head)), 3, 0, Math.PI * 2);
        c!.fill();
        if (hitI > 0 && head >= hitI) {
          const f = (data[hitI - 1] - PUBLIC_STOP) / (data[hitI - 1] - data[hitI]);
          c!.fillStyle = "rgba(240,138,108,.95)";
          c!.beginPath();
          c!.arc(X(hitI - 1 + f), Y(PUBLIC_STOP), 4, 0, Math.PI * 2);
          c!.fill();
          label("taken out by the dip, then the price came back", X(hitI) + 10, Y(PUBLIC_STOP) + 35, "rgba(240,138,108,.85)");
        }
        if (head >= half && head < n - 1) label("your stop ▮▮▮▮▮ sealed", X(head) + 12, Y(at(head)) + 24, "rgba(232,176,75,.75)");
        if (head >= lowI) label(`low $${LOW} · nobody aimed at a sealed stop`, X(lowI) - 240 * k, Y(LOW) + 24, "rgba(232,176,75,.85)");
        c!.globalAlpha = 1;
      }

      // Fog banks with scroll parallax, thinning toward the end of the page.
      c!.globalAlpha = clamp((0.7 - 0.25 * heroK) * (1 - 0.7 * end));
      fog.forEach((sprite, layer) => {
        const speed = (W - L) / (80 + layer * 40);
        const s = (520 + layer * 180) * Math.max(0.6, W / 1400);
        for (let j = 0; j < 8; j++) {
          const x = L + ((j * (W - L) * 0.19 + t * speed + layer * 260) % ((W - L) * 1.3)) - (W - L) * 0.15;
          if (heroA > 0.5 && x < mid - 80) continue;
          const fy = ((((H * (0.12 + 0.22 * layer) + 90 * Math.sin(j * 2.3 + layer) - y * (0.04 + 0.05 * layer)) % (H * 1.2)) + H * 1.2) % (H * 1.2)) - H * 0.1;
          c!.drawImage(sprite, x - s / 2, fy - s * 0.3, s, s * 0.6);
          c!.drawImage(sprite, x - s / 2, fy - s * 0.3, s, s * 0.6);
        }
      });
      c!.globalAlpha = 1;
    }

    function loop(now: number) {
      raf = requestAnimationFrame(loop);
      if (document.hidden || now - last < 33) return;
      last = now;
      draw(now);
    }

    collectBlocks();
    size();
    window.addEventListener("resize", size);
    window.addEventListener("resize", collectLater);
    for (const root of document.querySelectorAll("main, footer")) mo.observe(root, { childList: true, subtree: true, characterData: true });
    const stop = () => {
      window.clearTimeout(collectTimer);
      mo.disconnect();
      window.removeEventListener("resize", size);
      window.removeEventListener("resize", collectLater);
    };
    if (reduce) {
      const still = () => draw(performance.now());
      window.addEventListener("scroll", still, { passive: true });
      document.fonts.ready.then(still);
      return () => (stop(), window.removeEventListener("scroll", still));
    }
    document.fonts.ready.then(() => {
      collectBlocks();
      start = performance.now();
      raf = requestAnimationFrame(loop);
    });
    return () => (stop(), cancelAnimationFrame(raf));
  }, []);

  return (
    <canvas
      ref={ref}
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
      role="img"
      aria-label={`Real TSLA daily closes from ${TSLA_CLOSES.from} to ${TSLA_CLOSES.to} over a misted lake. A visible stop at $${PUBLIC_STOP} is taken out by a dip and the price recovers. A sealed stop in the mist is never reached. Both stops are illustrative.`}
    />
  );
}
