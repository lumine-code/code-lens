const path = require("node:path");

describe("Viewport tracking across editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, tracker, extra, visibilityBindings;

  beforeEach(async () => {
    const workspace = lumine.workspace.getElement();
    workspace.style.width = "800px";
    workspace.style.height = "400px";
    jasmine.attachToDOM(workspace);
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(300));
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    spyOn(editor, "getFirstVisibleScreenRow").and.returnValue(0);
    spyOn(editor, "getLastVisibleScreenRow").and.returnValue(20);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    element = editor.getElement();
    await waitForFrames(() => element.isVisible());
    visibilityBindings = [];
    const subscribe = element.onDidChangeVisibility.bind(element);
    spyOn(element, "onDidChangeVisibility").and.callFake((callback) => {
      const subscription = subscribe(callback);
      const dispose = spyOn(subscription, "dispose").and.callThrough();
      visibilityBindings.push({ callback, dispose });
      return subscription;
    });
    const pack = await lumine.packages.activatePackage(path.join(__dirname, ".."));
    tracker = pack.mainModule.manager.tracker;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("code-lens");
    await lumine.workspace.discardEditorWindows();
  });

  it("rebinds visibility and scroll timers to the editor's new window", async () => {
    const target = extra.getDOMWindow();
    const sourceTimers = spyOn(window, "setTimeout").and.callThrough();
    const clear = spyOn(window, "clearTimeout").and.callThrough();
    element.emitter.emit("did-change-scroll-top", 10);
    const sourceTimer = sourceTimers.calls.all().find(({ args }) => args[1] === 150);
    expect(sourceTimer).toBeDefined();
    const stale = jasmine.createSpy("stale after moving");
    tracker.onDidBecomeStale(stale);
    // Simulate the destination already being rendered when did-attach arrives.
    spyOn(element, "isVisible").and.returnValue(true);

    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    expect(clear).toHaveBeenCalledWith(sourceTimer.returnValue);
    expect(visibilityBindings[0].dispose).toHaveBeenCalledTimes(1);
    expect(visibilityBindings).toHaveSize(2);
    expect(element.ownerDocument.defaultView).toBe(target);
    expect(tracker.visibleRangeForEditor(editor)).not.toBeNull();
    expect(stale).toHaveBeenCalledTimes(1);
    visibilityBindings[1].callback(true);
    expect(stale).toHaveBeenCalledTimes(1);

    const timer = spyOn(target, "setTimeout").and.callThrough();
    element.emitter.emit("did-change-scroll-top", 20);
    expect(timer.calls.all().filter(({ args }) => args[1] === 150)).toHaveSize(1);
  });

  it("retires scroll callbacks queued in the source window before transfer", async () => {
    const timer = spyOn(window, "setTimeout").and.callThrough();
    element.emitter.emit("did-change-scroll-top", 10);
    const callback = timer.calls.all().find(({ args }) => args[1] === 150).args[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    editor.getLastVisibleScreenRow.and.returnValue(100);
    const stale = jasmine.createSpy("stale viewport");
    tracker.onDidBecomeStale(stale);
    callback();
    expect(stale).not.toHaveBeenCalled();
  });

  it("ignores a retired visibility callback after a round trip back to its window", async () => {
    const originalPane = lumine.workspace.paneForItem(editor);
    const obsolete = visibilityBindings[0];
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.workspace.movePaneItem(editor, { targetPane: originalPane });
    advanceClock(200);
    element.getComponent().didHide();
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
    const stale = jasmine.createSpy("stale from retired visibility callback");
    tracker.onDidBecomeStale(stale);
    obsolete.callback(true);
    expect(stale).not.toHaveBeenCalled();
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
  });
});
