// Shared CDP viewport pinning for the UI regression scripts.
//
// The app window is 1410x829 CSS px.  Many regression scripts used to force a
// 1500x950 emulated viewport; Chromium/WebView2 does not scale that down to the
// real window, so the rightmost 90 CSS px (and the right third of the 268px
// format panel) was simply clipped while the script's CDP session was alive.
// The CSS width of `aside.fp` still reported 268px, which is why a plain
// getBoundingClientRect() probe looked healthy.
//
// pinViewport() clears any emulation, reads the *real* window size, then pins
// the emulated viewport to at most that size.  VIEW_SIZE can still be used to
// request a smaller deterministic viewport, but never a larger one.
export async function pinViewport(send) {
  await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  await new Promise((r) => setTimeout(r, 150));

  const probe = await send('Runtime.evaluate', {
    expression: 'JSON.stringify([window.innerWidth, window.innerHeight, window.outerWidth, window.outerHeight])',
    returnByValue: true,
  });
  const [realW, realH] = JSON.parse(probe.result.value);
  if (!(realW > 0 && realH > 0)) throw new Error(`cannot read real viewport: ${probe.result.value}`);

  const requested = (process.env.VIEW_SIZE || '').split('x').map(Number);
  const w = Number.isFinite(requested[0]) && requested[0] > 0 ? Math.min(requested[0], realW) : realW;
  const h = Number.isFinite(requested[1]) && requested[1] > 0 ? Math.min(requested[1], realH) : realH;

  await send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: 1, mobile: false,
  });
  await new Promise((r) => setTimeout(r, 150));

  // Built-in guard: the layout viewport must never exceed the visible window,
  // otherwise the right-hand format panel is cut off on screen.
  const fit = await send('Runtime.evaluate', {
    expression: 'JSON.stringify([window.innerWidth, window.outerWidth])',
    returnByValue: true,
  });
  const [innerW, outerW] = JSON.parse(fit.result.value);
  if (innerW > outerW + 1) {
    throw new Error(`emulated viewport ${innerW}px is wider than the visible window ${outerW}px; the format panel would be clipped`);
  }
  return { w, h };
}

// Emulation overrides are scoped to a CDP session and disappear when the
// script closes its socket, but clearing explicitly keeps the visible window
// sane even when a script keeps its session open for post-run inspection.
export async function releaseViewport(send) {
  await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
}
