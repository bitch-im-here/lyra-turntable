// src/main.tsx — the webview entry: mounts <App/> under StrictMode on #root.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";

const h = vi.hoisted(() => {
  const render = vi.fn();
  const createRoot = vi.fn((_el: Element) => ({ render }));
  return { render, createRoot };
});

vi.mock("react-dom/client", () => ({ createRoot: h.createRoot, default: { createRoot: h.createRoot } }));
vi.mock("../../../src/app/App", () => ({ default: function FakeApp() { return null; } }));

describe("main.tsx entry", () => {
  beforeEach(() => {
    vi.resetModules();
    h.render.mockClear();
    h.createRoot.mockClear();
    document.body.innerHTML = '<div id="root"></div>';
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("creates the root on #root and renders <App/> inside <StrictMode>", async () => {
    await import("../../../src/main");
    const { default: App } = await import("../../../src/app/App");

    expect(h.createRoot).toHaveBeenCalledTimes(1);
    expect(h.createRoot.mock.calls[0][0]).toBe(document.getElementById("root"));

    expect(h.render).toHaveBeenCalledTimes(1);
    const tree = h.render.mock.calls[0][0] as { type: unknown; props: { children: { type: unknown } } };
    expect(tree.type).toBe(StrictMode);
    expect(tree.props.children.type).toBe(App);
  });
});
