import katex from "katex";
import type { MermaidEquation } from "@nteract/mermaid-renderer";

// Pele measures in CSS pixels. Measure the same native MathML node we display.
export function diagramMath(tex: string, size: number, document: Document): MermaidEquation | null {
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:absolute;visibility:hidden;white-space:nowrap;display:inline-block";
  probe.style.fontSize = size + "px";
  try {
    katex.render(tex, probe, { displayMode: true, output: "mathml", trust: false, maxSize: 20 });
    const math = probe.querySelector("math");
    if (!math) return null;
    math.style.fontSize = size + "px";
    document.body.append(probe);
    const { width, height } = math.getBoundingClientRect();
    return width > 0 && height > 0 ? { math, width, height } : null;
  } catch {
    return null;
  } finally {
    probe.remove();
  }
}
