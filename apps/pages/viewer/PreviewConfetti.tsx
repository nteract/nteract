import { useEffect, useRef } from "react";

// Keep the burst inside the dialog, separate from the approved image and the
// scrollable footer. The launch point is where Publish preview was before Done.
export function PreviewConfetti() {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = layer.current;
    if (!host?.animate || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches)
      return;

    const range = Math.min(host.clientWidth, 430);
    const colors = ["var(--highlight-blue)", "var(--highlight-green)", "var(--highlight-yellow)"];
    const count = 32;
    for (let i = 0; i < count; i++) {
      const bar = document.createElement("i");
      bar.style.height = `${13 + 5 * Math.random()}px`;
      bar.style.backgroundColor = colors[i % colors.length];
      host.append(bar);

      // Spread the landing points evenly. Vary the arc and spin independently.
      const dx = 80 - (range - 24) * ((i + 0.5) / count);
      const height = 54 + 108 * Math.random();
      const angle = Math.random() * 180;
      const spin = (i % 2 ? -1 : 1) * (145 + Math.random() * 275);
      const frames = Array.from({ length: 13 }, (_, step) => {
        const t = step / 12;
        const x = dx * t * (2 - t);
        const y = height * t * (4.85 * t - 4.4);
        return {
          transform: `translate(${x}px, ${y}px) rotate(${angle + spin * t}deg)`,
          opacity: Math.min(1, 16 * t, 4 * (1 - t)),
        };
      });
      const flight = bar.animate(frames, { duration: 1030, delay: Math.random() * 110 });
      flight.onfinish = () => bar.remove();
    }
    return () => {
      for (const flight of host.getAnimations({ subtree: true })) flight.cancel();
      host.replaceChildren();
    };
  }, []);
  return <div ref={layer} className="preview-confetti" aria-hidden="true" />;
}
