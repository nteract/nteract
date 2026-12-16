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
    const gravity = 660; // px/s²
    const drop = 90; // Clear the 54px launch inset and the entire rotated bar.
    for (let i = 0; i < count; i++) {
      const bar = document.createElement("i");
      bar.style.height = `${13 + 5 * Math.random()}px`;
      bar.style.backgroundColor = colors[i % colors.length];
      host.append(bar);

      // Spread the landing points evenly. Vary the arc and spin independently.
      const dx = 80 - (range - 24) * ((i + 0.5) / count);
      const height = 54 + 108 * Math.random();
      const rise = Math.sqrt((2 * height) / gravity);
      const duration = rise + Math.sqrt((2 * (height + drop)) / gravity);
      const angle = Math.random() * 180;
      const spin = (i % 2 ? -1 : 1) * (145 + Math.random() * 275);
      const frames = Array.from({ length: 17 }, (_, step) => {
        const t = step / 16;
        const x = dx * t * (1.5 - 0.5 * t);
        const y = (gravity / 2) * (duration * t - rise) ** 2 - height;
        return {
          transform: `translate(${x}px, ${y}px) rotate(${angle + spin * t}deg)`,
          opacity: 1,
        };
      });
      const flight = bar.animate(frames, {
        duration: duration * 1000,
        delay: Math.random() * 110,
        fill: "forwards",
      });
      flight.onfinish = () => bar.remove();
    }
    return () => {
      for (const flight of host.getAnimations({ subtree: true })) flight.cancel();
      host.replaceChildren();
    };
  }, []);
  return <div ref={layer} className="preview-confetti" aria-hidden="true" />;
}
