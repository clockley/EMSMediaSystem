import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSlideTransition, resolveTransitionGroupForPlayback, slideTransitionForPlayback, slideTransitionOverrideSnapshot } from "../src/shared/app-media-utils.mjs";
import { EMS_SAFE_DEFAULT_THEME, resolveThemeForTarget } from "../src/shared/theme-resolver.mjs";

const globalTransition = { effect: "zoom", durationMs: 900 };

test("motion blur is a selectable transition", () => {
  assert.deepEqual(normalizeSlideTransition({ effect: "motion-blur", durationMs: 400 }), {
    effect: "motion-blur",
    durationMs: 400,
  });
});

test("water ripple is a selectable transition", () => {
  assert.deepEqual(normalizeSlideTransition({ effect: "water-ripple", durationMs: 800 }), {
    effect: "water-ripple",
    durationMs: 800,
  });
});

test("glass shatter is a selectable transition", () => {
  assert.deepEqual(normalizeSlideTransition({ effect: "glass-shatter", durationMs: 700 }), {
    effect: "glass-shatter",
    durationMs: 700,
  });
});

test("slides inherit the current global transition, including its factory default", () => {
  assert.deepEqual(slideTransitionForPlayback(), { effect: "fade", durationMs: 350 });
  assert.deepEqual(slideTransitionForPlayback(undefined, globalTransition), globalTransition);
  assert.deepEqual(slideTransitionForPlayback({ effect: "inherit" }, globalTransition), globalTransition);
});

test("custom slides can override the global effect, duration, or both", () => {
  assert.deepEqual(slideTransitionForPlayback({ effect: "none" }, globalTransition),
    { effect: "none", durationMs: 900 });
  assert.deepEqual(slideTransitionForPlayback({ durationMs: 100 }, globalTransition),
    { effect: "zoom", durationMs: 100 });
  assert.deepEqual(slideTransitionForPlayback({ effect: "slide-left", durationMs: 200 }, globalTransition),
    { effect: "slide-left", durationMs: 200 });
});

test("legacy theme transitions are ignored by theme and playback resolution", () => {
  const theme = structuredClone(EMS_SAFE_DEFAULT_THEME);
  theme.profiles.song.audience.transition = { type: "none", durationMs: 0 };
  assert.equal(resolveThemeForTarget({ theme, contentKind: "song", outputRole: "audience" }).transition, undefined);
  assert.deepEqual(resolveTransitionGroupForPlayback("in", {
    theme: theme.profiles.song.audience,
    globalTransitions: { in: globalTransition },
  }), globalTransition);
});


test("partial EMS overrides survive saving while untouched controls inherit", () => {
  assert.equal(slideTransitionOverrideSnapshot({ effect: "inherit", durationMs: 350 }), undefined);
  const partial = { durationMs: 100, lockBackground: false, easing: "linear" };
  assert.deepEqual(slideTransitionOverrideSnapshot(partial), partial);
  assert.deepEqual(slideTransitionForPlayback(partial, { ...globalTransition, lockBackground: true }),
    { effect: "zoom", durationMs: 100, easing: "linear" });
});
