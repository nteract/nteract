import assert from "node:assert/strict";
import test from "node:test";
import { figureTimings } from "./cold-open-probe.mjs";

const navigation = { navigation: 1100, load: 20, boot: 22, mount: 31, ready: 160 };
const expected = { navigation: 100, loaded: 120, boot: 122, mount: 131, ready: 160 };

test("interactive figures share the click clock, request spreads stay within a frame", () => {
  const result = figureTimings(
    [
      { ...navigation, id: "one", frame: 3, at: 1300 },
      { ...navigation, id: "two", frame: 1, at: 1150 },
    ],
    [
      { frame: 0, start: 0 },
      { frame: 1, start: 5 },
      { frame: 3, start: 200 },
      { frame: 3, start: 207 },
      { frame: 1, start: 9 },
    ],
    1000,
  );
  assert.deepEqual(result, {
    perView: [
      { ...expected, id: "one", frame: 3, interactive: 300, requests: 2, spread: 7 },
      { ...expected, id: "two", frame: 1, interactive: 160, requests: 2, spread: 4 },
    ],
    firstInteractive: 160,
    allInteractive: 300,
    maxFrameSpread: 7,
  });
});

test("a figure without requests does not claim a zero-length waterfall", () => {
  const result = figureTimings([{ ...navigation, id: "one", frame: 1, at: 1200 }], [], 1000);
  assert.equal(result.maxFrameSpread, undefined);
  assert.equal(result.perView[0].spread, null);
});
