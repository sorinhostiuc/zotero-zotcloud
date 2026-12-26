import { describe, expect, it } from "vitest";
import {
  baselineState, conflictsOf, decide, edit, EntityState, merge, mergeLegacy, newState, sharedForm,
} from "../../src/modules/core/conflict-resolver";
import { fromData } from "../../src/modules/core/entity";
import { ChangeEvent } from "../../src/modules/core/types";

const base = baselineState({ itemType: "book", "f:title": "T", "f:date": "2000", "t:x": 0 });
const a = (state: EntityState, changes: any, seq = 10) => edit(state, changes, "A", seq);
const b = (state: EntityState, changes: any, seq = 20) => edit(state, changes, "B", seq);
const c = (state: EntityState, changes: any, seq = 30) => edit(state, changes, "C", seq);
/** All three orders of meeting must agree. */
const agree = (...states: EntityState[]) => {
  const [x, y, z = y] = states;
  const results = [merge(merge(x, y), z), merge(merge(z, y), x), merge(y, merge(x, z)), merge(merge(merge(x, y), z), y)];
  for (const result of results) expect(sharedForm(result)).toBe(sharedForm(results[0]));
  return results[0];
};

describe("merge", () => {
  it("does not depend on the order when two devices created the item, one edited it, and a third gets both", () => {
    const fresh = newState({ itemType: "book", "f:title": "T" }, "C", 5);
    const other = newState({ itemType: "book", "f:title": "T" }, "B", 9);
    const edited = b(other, { "f:date": "2001" });
    const merged = agree(merge(fresh, other), edited);
    expect(sharedForm(merge(fresh, edited))).toBe(sharedForm(merged));
  });

  it("ends the same on all devices, whatever was exchanged when", () => {
    for (let seed = 1; seed <= 3000; seed++) {
      let n = seed;
      const pick = (max: number) => { n = (n * 1103515245 + 12345) % 2147483648; return Math.floor(n / 65536) % max; };
      const names = ["f:title", "f:date", "note", "t:x", "deleted"];
      const devices = ["A", "B", "C"], states: EntityState[] = [];
      let seq = 1;
      for (const device of devices) {
        const f = { itemType: "book", "f:title": "T" };
        states.push(pick(2) ? newState(f, device, seq++) : states.length && pick(2) ? states[0] : baselineState(f));
      }
      for (let step = 0; step < 14; step++) {
        const i = pick(3);
        if (pick(2)) states[i] = merge(states[i], states[pick(3)]);
        else states[i] = edit(states[i], { [names[pick(5)]]: pick(3) ? `v${step}` : undefined }, devices[i], seq++);
      }
      for (let round = 0; round < 3; round++) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) states[i] = merge(states[i], states[j]);
      expect(sharedForm(states[1]), `seed ${seed}`).toBe(sharedForm(states[0]));
      expect(sharedForm(states[2]), `seed ${seed}`).toBe(sharedForm(states[0]));
    }
  });

  it("takes both when different values were changed (A-03)", () => {
    const merged = agree(a(base, { "f:title": "from A" }), b(base, { "f:date": "2001" }));
    expect(merged.f).toMatchObject({ "f:title": "from A", "f:date": "2001" });
    expect(conflictsOf(merged)).toBeNull();
  });

  it("keeps both versions of the same value, whichever is newer (E-04)", () => {
    for (const [seqA, seqB] of [[10, 20], [20, 10]]) {
      const mine = a(base, { "f:title": "from A" }, seqA), theirs = b(base, { "f:title": "from B" }, seqB);
      agree(mine, theirs);
      expect(merge(mine, theirs).f["f:title"]).toBe("from A");
      expect(conflictsOf(merge(mine, theirs))!["f:title"][0].v).toBe("from B");
      expect(merge(theirs, mine).f["f:title"]).toBe("from B");
    }
  });

  it("is no conflict when one side had seen the other's value, or both wrote the same", () => {
    const first = a(base, { "f:title": "one" });
    const second = b(first, { "f:title": "two" }, 5); // with a clock that is behind
    expect(agree(first, second).f["f:title"]).toBe("two");
    expect(conflictsOf(agree(first, second))).toBeNull();
    expect(conflictsOf(agree(a(base, { "f:title": "same" }), b(base, { "f:title": "same" })))).toBeNull();
  });

  it("keeps three concurrent values, and a decision ends the conflict everywhere", () => {
    const three = agree(a(base, { "f:title": "1" }), b(base, { "f:title": "2" }), c(base, { "f:title": "3" }));
    expect(conflictsOf(three)!["f:title"]).toHaveLength(2);
    const decided = decide(three, { "f:title": "2" }, "A", 40);
    expect(conflictsOf(merge(three, decided))).toBeNull();
    expect(merge(three, decided).f["f:title"]).toBe("2");
  });

  it("deletion against a newer edit is a conflict, against an edit it knew it is not", () => {
    const edited = b(base, { "f:title": "work" });
    expect(conflictsOf(merge(edited, a(base, { deleted: true })))!.deleted).toBeTruthy();
    expect(merge(edited, a(base, { deleted: true })).f.deleted).toBeUndefined();
    const deleted = a(edited, { deleted: true });
    expect(conflictsOf(merge(edited, deleted))).toBeNull();
    expect(merge(edited, deleted).f.deleted).toBe(true);
  });

  it("merges tags as a set: additions of both, and a removal stays removed (A-16)", () => {
    const merged = agree(a(base, { "t:x": undefined, "t:a": 0 }), b(base, { "t:b": 0 }));
    expect(Object.keys(merged.f).filter(name => name.startsWith("t:"))).toEqual(["t:a", "t:b"]);
    expect(conflictsOf(merged)).toBeNull();
  });
});

describe("events of 0.1.11", () => {
  const event = (type: ChangeEvent["type"], fields: any, clock: any, timestamp: number, more: any = {}): ChangeEvent => ({
    id: "e", deviceId: "O", timestamp, vectorClock: clock, type, entityType: "item", entityKey: "ABCDEFGH", libraryID: 1,
    data: type === "delete" ? {} : { fields: { itemType: "book", ...fields }, creators: [], tags: [{ tag: "x" }], collections: [], ...more },
  });
  const apply = (state: EntityState | undefined, e: ChangeEvent) => mergeLegacy(state, e, fromData("item", e.entityKey, e.data, true), "A");

  it("applied again changes nothing (A-01)", () => {
    const old = event("modify", { title: "old", date: "2000" }, { O: 3 }, 100);
    const once = apply(base, old);
    const later = a(once, { "f:title": "newer" }, 200);
    expect(apply(once, old)).toEqual(once);
    expect(apply(later, old)).toEqual(later);
  });

  it("holds an unseen edit of mine as a conflict and takes the other values", () => {
    const mine = a(base, { "f:title": "mine" }, 200);
    const merged = apply(mine, event("modify", { title: "theirs", date: "2001" }, { O: 3 }, 100));
    expect(merged.f).toMatchObject({ "f:title": "mine", "f:date": "2001" });
    expect(conflictsOf(merged)!["f:title"][0].v).toBe("theirs");
  });

  it("does not take an old copy of a value for an edit", () => {
    const mine = a(base, { "f:title": "mine" }, 200);
    const merged = apply(mine, event("modify", { title: "T", date: "2001" }, { O: 3 }, 300));
    expect(merged.f["f:title"]).toBe("mine");
    expect(conflictsOf(merged)).toBeNull();
  });

  it("a delete moves to the Trash and never erases; against an unseen edit it is a conflict", () => {
    const deleted = apply(base, event("delete", {}, { O: 3 }, 100));
    expect(deleted.f.deleted).toBe(true);
    expect(deleted.f.erased).toBeUndefined();
    const kept = apply(a(base, { "f:title": "mine" }, 200), event("delete", {}, { O: 3 }, 300));
    expect(kept.f.deleted).toBeUndefined();
    expect(conflictsOf(kept)!.deleted).toBeTruthy();
  });

  it("does not remove what that version cannot express (A-04, A-15)", () => {
    const rich = newState({ itemType: "attachment", linkMode: "linked_file", path: "/x/a.pdf", note: "n", "r:q": "u" }, "A", 5);
    const merged = apply(rich, { ...event("modify", { itemType: "attachment", title: "new" }, { A: 5, O: 3 }, 100) });
    expect(merged.f).toMatchObject({ "f:title": "new", linkMode: "linked_file", path: "/x/a.pdf", note: "n", "r:q": "u" });
  });
});
