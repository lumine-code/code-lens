const assert = require("node:assert/strict");

// A service registration, a command or a grammar change can all start
// requests. Await the newest request for this editor, including rejections,
// without advancing the editor's debounce clock.
module.exports = function trackFetch(t, manager, editor) {
  const fetch = t.mock.method(manager, "fetch");
  return function latestFetch(target = editor) {
    const call = fetch.mock.calls.findLast(({ arguments: [state] }) => state.editor === target);
    assert.ok(call, "Expected a new Code Lens request for this editor");
    fetch.mock.resetCalls();
    return call.result;
  };
};
