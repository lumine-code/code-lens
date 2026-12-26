const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Code Lens resolution in an already visible viewport", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, main, lease;
  const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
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
    await settle();
    assert.notEqual(main.manager.tracker.visibleRangeForEditor(editor), null);
  });

  afterEach(() => {
    lease?.dispose();
    lease = null;
  });

  it("resolves an asynchronous result without requiring scrolling or typing", async (t) => {
    let finish;
    const resolve = t.mock.fn(async (item) => ({ ...item, title: "3 references" }));
    lease = lumine.packages.serviceHub.provide("code-lens.provider", "1.0.0", {
      codeLenses: () =>
        new Promise((done) => {
          finish = done;
        }),
      resolveCodeLens: resolve,
    });
    await settle();
    finish([lens()]);
    await settle();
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
    await settle();
    const entry = main.manager.states.get(editor).rows.get(0);
    current = lens();
    lumine.commands.dispatch(editor.getElement(), "code-lens:refresh");
    await settle();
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
    await settle();
    assert.equal(resolve.mock.callCount(), 0);
    await lumine.workspace.open(editor);
    await waitForFrames(() => resolve.mock.callCount() === 1);
    await settle();
    assert.equal(main.manager.states.get(editor).rows.get(0).item.textContent, "Revealed");
  });
});
