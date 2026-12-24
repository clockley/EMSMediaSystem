import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupExtractedProjectMedia,
  loadEmprojSnapshot,
  saveEmprojSnapshot,
} from "../src/main-process/emproj.mjs";

for (const packMedia of [false, true]) {
  test(`same-id deck cues preserve independent edits in ${packMedia ? "packed" : "working"} archives`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ems-deck-cue-edits-"));
    const loadedSnapshots = [];
    t.after(async () => {
      for (const snapshot of loadedSnapshots) await cleanupExtractedProjectMedia(snapshot);
      await rm(root, { recursive: true, force: true });
    });
    const firstImage = path.join(root, "first.png");
    const secondImage = path.join(root, "second.png");
    await writeFile(firstImage, "first image");
    await writeFile(secondImage, "second image");
    let snapshot = {
      mediaQueue: [firstImage, secondImage].map((image, index) => ({
        id: `cue-${index}`, type: "deck", path: "deck://shared-deck",
        source: { kind: "deck", deckId: "shared-deck" },
        deckSnapshot: {
          id: "shared-deck", title: `Cue ${index}`,
          pages: [{ id: "page", background: { path: image }, objects: [{ type: "text", text: `Edited ${index}` }] }],
        },
      })),
    };
    for (let round = 0; round < 2; round++) {
      const project = path.join(root, `round-${round}.emproj`);
      await saveEmprojSnapshot(project, snapshot, {}, { packMedia });
      snapshot = await loadEmprojSnapshot(project);
      loadedSnapshots.push(snapshot);
      assert.equal(snapshot.mediaQueue.length, 2);
      for (const [index, cue] of snapshot.mediaQueue.entries()) {
        assert.equal(cue.deckSnapshot.id, "shared-deck");
        assert.equal(cue.deckSnapshot.title, `Cue ${index}`);
        assert.equal(cue.deckSnapshot.pages[0].objects[0].text, `Edited ${index}`);
        assert.equal(await readFile(cue.deckSnapshot.pages[0].background.path, "utf8"), index ? "second image" : "first image");
      }
    }
  });

  test(`native decks survive repeated ${packMedia ? "packed" : "working"} project round trips`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ems-deck-round-trip-"));
    const loadedSnapshots = [];
    t.after(async () => {
      for (const snapshot of loadedSnapshots) await cleanupExtractedProjectMedia(snapshot);
      await rm(root, { recursive: true, force: true });
    });
    const imagePath = path.join(root, "background.png");
    const imageBytes = Buffer.from("deck image content");
    await writeFile(imagePath, imageBytes);
    let snapshot = {
      mediaQueue: [{
        id: "deck-cue",
        type: "deck",
        path: "deck://native-deck",
        name: "Native deck",
        source: { kind: "deck", deckId: "native-deck", pageId: "page-1" },
        currentSlideId: "page-1",
        autoAdvance: false,
        deckSnapshot: {
          id: "native-deck",
          title: "Native deck",
          theme: { backgroundPath: imagePath },
          pages: [{
            id: "page-1",
            background: { path: imagePath },
            objects: [
              { id: "text-1", type: "text", text: "Welcome" },
              { id: "image-1", type: "image", image: { path: imagePath } },
            ],
          }],
        },
      }],
    };

    for (let round = 0; round < 2; round += 1) {
      const projectPath = path.join(root, `deck-${round}.emproj`);
      await saveEmprojSnapshot(projectPath, snapshot, {}, { packMedia });
      snapshot = await loadEmprojSnapshot(projectPath);
      loadedSnapshots.push(snapshot);
      assert.equal(snapshot.mediaQueue.length, 1);
      const cue = snapshot.mediaQueue[0];
      assert.equal(cue.type, "deck");
      assert.equal(cue.path, "deck://native-deck");
      assert.equal(cue.missing, false);
      assert.equal(cue.id, "deck-cue");
      assert.equal(cue.source.deckId, "native-deck");
      assert.equal(cue.source.pageId, "page-1");
      assert.equal(cue.currentSlideId, "page-1");
      assert.equal(cue.autoAdvance, false);
      assert.equal(cue.songSnapshot, undefined);
      assert.equal(cue.deckSnapshot.id, "native-deck");
      assert.equal(cue.deckSnapshot.title, "Native deck");
      assert.equal(cue.deckSnapshot.pages[0].objects[0].text, "Welcome");
      for (const mediaPath of [
        cue.deckSnapshot.theme.backgroundPath,
        cue.deckSnapshot.pages[0].background.path,
        cue.deckSnapshot.pages[0].objects[1].image.path,
      ]) {
        assert.deepEqual(await readFile(mediaPath), imageBytes);
        if (packMedia) assert.notEqual(mediaPath, imagePath);
      }
    }
  });
}

test("a missing linked image cannot inherit the next asset's path on resave", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-missing-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "service.emproj");
  const first = path.join(root, "first.png");
  const second = path.join(root, "second.png");
  await writeFile(first, "first");
  await writeFile(second, "second");
  await saveEmprojSnapshot(project, { mediaQueue: [{
    type: "deck", path: "deck://test", source: { kind: "deck", deckId: "test" },
    deckSnapshot: {
      id: "test", theme: { backgroundPath: first },
      pages: [{ id: "page", background: { path: first }, objects: [
        { type: "image", image: { path: first } },
        { type: "image", image: { path: second } },
      ] }],
    },
  }] });
  await rm(first);
  const missing = await loadEmprojSnapshot(project);
  t.after(() => cleanupExtractedProjectMedia(missing));
  await saveEmprojSnapshot(project, missing);
  await writeFile(first, "restored");
  const restored = await loadEmprojSnapshot(project);
  t.after(() => cleanupExtractedProjectMedia(restored));
  const deck = restored.mediaQueue[0].deckSnapshot;
  assert.equal(deck.theme.backgroundPath, first);
  assert.equal(deck.pages[0].background.path, first);
  assert.deepEqual(deck.pages[0].objects.map(obj => obj.image.path), [first, second]);
});

test("an oversized archive cannot replace the last readable project", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-save-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "service.emproj");
  await saveEmprojSnapshot(project, { mediaQueue: [] });
  const before = await readFile(project);
  // One document per deck plus the six root entries exceeds the 10,000 entry limit.
  const mediaQueue = Array.from({ length: 9995 }, (_, i) => ({
    type: "deck", path: "deck://" + i, source: { kind: "deck", deckId: String(i) },
    deckSnapshot: { id: String(i), pages: [{ id: "page" }] },
  }));
  await assert.rejects(saveEmprojSnapshot(project, { mediaQueue }), /too many entries/);
  assert.deepEqual(await readFile(project), before);
});

test("project transitions retain independent overrides and only autosaves retain navigation", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ems-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = path.join(root, "cue.png");
  await writeFile(image, "image");
  const transitions = [
    { durationMs: 200 }, { effect: "fade" },
    { effect: "wipe-right", durationMs: 800, easing: "ease-in", ramp: 0.4, lockBackground: true, mirrorEasing: false },
  ];
  const snapshot = {
    mediaQueue: transitions.map(transition => ({ type: "image", path: image, transition })),
    currentMode: 1, currentQueueIndex: 1, previewCueIndex: 2,
  };
  for (const autosave of [true, false]) {
    const project = path.join(root, "service.emproj");
    await saveEmprojSnapshot(project, snapshot, {}, { autosave });
    const restored = await loadEmprojSnapshot(project);
    t.after(() => cleanupExtractedProjectMedia(restored));
    assert.deepEqual(restored.mediaQueue.map(item => item.transition), transitions);
    assert.equal(restored.currentMode, autosave ? 1 : 0);
    assert.equal(restored.currentQueueIndex, autosave ? 1 : -1);
    assert.equal(restored.previewCueIndex, autosave ? 2 : -1);
  }
});
