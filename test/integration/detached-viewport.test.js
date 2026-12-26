const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Viewport tracking across editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, tracker, extra, visibilityBindings;

  beforeEach(async (t) => {
    const workspace = lumine.workspace.getElement();
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    globalThis.attachToDOM(workspace);
    editor = await lumine.workspace.open();
    const stopped = Promise.withResolvers();
    const subscription = editor.onDidStopChanging(stopped.resolve);
    try {
      editor.setText("x\n".repeat(300));
      await stopped.promise;
    } finally {
      subscription.dispose();
    }
    t.mock.method(editor, "getFirstVisibleScreenRow", () => 0);
    t.mock.method(editor, "getLastVisibleScreenRow", () => 20);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    element = editor.getElement();
    await waitForFrames(() => element.isVisible());
    visibilityBindings = [];
    const subscribe = element.onDidChangeVisibility.bind(element);
    t.mock.method(element, "onDidChangeVisibility", (callback) => {
      const subscription = subscribe(callback);
      const dispose = t.mock.method(subscription, "dispose");
      visibilityBindings.push({ callback, dispose });
      return subscription;
    });
    const pack = await lumine.packages.activatePackage(path.join(__dirname, "../.."));
    tracker = pack.mainModule.manager.tracker;
  });

  afterEach(async () => {
    try {
      await lumine.packages.deactivatePackage("code-lens");
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("rebinds visibility and scroll timers to the editor's new window", async (t) => {
    const target = extra.getDOMWindow();
    const sourceTimers = t.mock.method(window, "setTimeout");
    const clear = t.mock.method(window, "clearTimeout");
    element.emitter.emit("did-change-scroll-top", 10);
    const sourceTimer = sourceTimers.mock.calls.find(({ arguments: args }) => args[1] === 150);
    assert.notEqual(sourceTimer, undefined);
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    // Simulate the destination already being rendered when did-attach arrives.
    t.mock.method(element, "isVisible", () => true);

    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    globalThis.assertCalledWith(clear, sourceTimer.result);
    assert.equal(visibilityBindings[0].dispose.mock.callCount(), 1);
    assert.equal(visibilityBindings.length, 2);
    assert.equal(element.ownerDocument.defaultView, target);
    assert.notEqual(tracker.visibleRangeForEditor(editor), null);
    assert.equal(stale.mock.callCount(), 1);
    visibilityBindings[1].callback(true);
    assert.equal(stale.mock.callCount(), 1);

    const timer = t.mock.method(target, "setTimeout");
    element.emitter.emit("did-change-scroll-top", 20);
    assert.equal(timer.mock.calls.filter(({ arguments: args }) => args[1] === 150).length, 1);
  });

  it("retires scroll callbacks queued in the source window before transfer", async (t) => {
    const timer = t.mock.method(window, "setTimeout");
    element.emitter.emit("did-change-scroll-top", 10);
    const callback = timer.mock.calls.find(({ arguments: args }) => args[1] === 150).arguments[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 100);
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    callback();
    assert.equal(stale.mock.callCount(), 0);
  });

  it("ignores a retired visibility callback after a round trip back to its window", async (t) => {
    const originalPane = lumine.workspace.paneForItem(editor);
    const obsolete = visibilityBindings[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.workspace.movePaneItem(editor, { targetPane: originalPane });
    await waitForFrames(() => tracker.visibleRangeForEditor(editor) != null);
    element.getComponent().didHide();
    assert.equal(tracker.visibleRangeForEditor(editor), null);
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    obsolete.callback(true);
    assert.equal(stale.mock.callCount(), 0);
    assert.equal(tracker.visibleRangeForEditor(editor), null);
  });
});
