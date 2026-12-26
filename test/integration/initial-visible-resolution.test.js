const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const trackFetch = require("./track-fetch");
describe("Code Lens resolution in an already visible viewport", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let latestFetch, editor, main, lease;
  const waitForLabel = (label) =>
    waitForFrames(() => main.manager.states.get(editor).rows.get(0)?.item.textContent === label, {
      description: "the visible label " + label,
    });
  const lens = () => ({
    range: [
      [0, 0],
      [0, 4],
    ],
  });

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"]) {
      t.mock.method(lumine.shell, method, async () => {});
    }
    t.mock.method(lumine.application, "openWindow", async () => {});
    const workspace = lumine.workspace.getElement();
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    globalThis.attachToDOM(workspace);
    editor = await lumine.workspace.open();
    editor.setText("visible symbol\n");
    await waitForFrames(() => editor.getElement().isVisible());
    main = (await lumine.packages.activatePackage("code-lens")).mainModule;
    latestFetch = trackFetch(t, main.manager, editor);
    assert.notEqual(main.manager.tracker.visibleRangeForEditor(editor), null);
  });

  afterEach(() => {
    lease?.dispose();
    lease = null;
  });

  it("resolves an asynchronous result without requiring scrolling or typing", async (t) => {
    const request = Promise.withResolvers();
    const resolve = t.mock.fn(async (item) => ({ ...item, title: "3 references" }));
    lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", {
      codeLenses: () => request.promise,
      resolveCodeLens: resolve,
    });
    const pending = latestFetch();
    request.resolve([lens()]);
    await pending;
    await waitForLabel("3 references");
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(main.manager.states.get(editor).rows.get(0).item.textContent, "3 references");
  });

  it("resolves a refreshed placeholder while retaining the visible row", async (t) => {
    let current = { ...lens(), title: "Before refresh" };
    const resolve = t.mock.fn(async (item) => ({ ...item, title: "After refresh" }));
    lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", {
      codeLenses: () => [current],
      resolveCodeLens: resolve,
    });
    await latestFetch();
    const entry = main.manager.states.get(editor).rows.get(0);
    current = lens();
    lumine.commands.dispatch(editor.getElement(), "code-lens:refresh");
    await latestFetch();
    await waitForLabel("After refresh");
    assert.equal(main.manager.states.get(editor).rows.get(0), entry);
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(entry.item.textContent, "After refresh");
  });

  it("defers a hidden editor's placeholder until its tab is revealed", async (t) => {
    await lumine.workspace.open();
    await waitForFrames(() => !editor.getElement().isVisible());
    assert.equal(main.manager.tracker.visibleRangeForEditor(editor), null);
    const resolve = t.mock.fn(async (item) => ({ ...item, title: "Revealed" }));
    lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", {
      codeLenses: (target) => (target === editor ? [lens()] : []),
      resolveCodeLens: resolve,
    });
    await latestFetch();
    assert.equal(resolve.mock.callCount(), 0);
    await lumine.workspace.open(editor);
    await waitForLabel("Revealed");
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(main.manager.states.get(editor).rows.get(0).item.textContent, "Revealed");
  });
});
