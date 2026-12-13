// Serialized into each disposable view. Exercise a fixture click handler once
// its rendered content intersects the viewport, without scrolling the reader.
// This is a synthetic interaction, not a measure of pointer input latency.
export function probeFigure(el, id) {
  el.addEventListener("click", () => {
    el.dataset.selected = "true";
  });
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.intersectionRatio > 0)) return;
    observer.disconnect();
    el.click();
    if (el.dataset.selected === "true")
      window.__figure = { id, at: performance.timeOrigin + performance.now() };
  });
  observer.observe(el);
}

// Compare only starts in the same frame. Node observes a request even on a
// cache hit. Its clock is independent of the browser's navigation clock.
export function figureTimings(figures, catalog, start) {
  const perView = figures.map(({ id, at, frame, navigation, load, boot, mount, ready }) => {
    const requests = catalog.filter((request) => request.frame === frame);
    const times = requests.map((request) => request.start);
    return {
      id,
      frame,
      navigation: navigation - start,
      loaded: navigation - start + load,
      boot: navigation - start + boot,
      mount: navigation - start + mount,
      ready,
      // Intersection can precede the host revealing the loaded iframe.
      interactive: Math.max(ready, at - start),
      requests: times.length,
      spread: times.length ? Math.max(...times) - Math.min(...times) : null,
    };
  });
  const times = perView.map((figure) => figure.interactive);
  const spreads = perView.flatMap(({ spread }) => (spread === null ? [] : [spread]));
  return {
    perView,
    firstInteractive: Math.min(...times),
    allInteractive: Math.max(...times),
    maxFrameSpread: spreads.length ? Math.max(...spreads) : undefined,
  };
}

// Check whether the top-level CDP setting also slows each output process.
// Run after sampling. A fixed amount of integer work, warmed up, without
// depending on timer precision or assuming a particular host clock speed.
export function cpuSample() {
  const samples = [];
  let value = 1;
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    for (let n = 0; n < 3000000; n++) value = Math.imul(value ^ n, 16777619);
    if (i >= 2) samples.push(performance.now() - start);
  }
  return { value, ms: samples.sort((a, b) => a - b)[2] };
}
