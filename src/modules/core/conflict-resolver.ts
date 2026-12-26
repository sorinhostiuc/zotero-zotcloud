import { ChangeEvent, EventVersions, Sibling } from "./types";
import { EntityType, Fields, fromData, isEmpty, isInternal, ParsedData, sameValue } from "./entity";

/**
 * What this device knows about one entity: the last synced state plus its own
 * edits. Every value carries the stamp of the edit that wrote it, so versions
 * are compared value by value and by origin, never by wall clock:
 *
 * - a version that already included my value and replaced it wins;
 * - a version that never saw my value and has another one is a conflict. Both
 *   are kept: mine in `f` (and in the library), the others in `x`;
 * - different values changed on different devices are simply both taken.
 *
 * merge() is commutative, associative and idempotent: devices that have
 * received the same events agree, whatever the order and however often. Only
 * the choice of what to show may differ, while a conflict is open.
 */
export interface EntityState extends EventVersions {
  f: Fields;
  /**
   * Values the library holds instead of `f`, because it refused them or
   * because they stay as they are on this device (file locations). They must
   * not be mistaken for a local edit.
   */
  l?: Fields;
}

/**
 * Stamp of a value nobody is known to have edited: it was there when this
 * device started to keep versions. Identified by its content, so equal
 * libraries agree without having exchanged anything.
 */
export const BASELINE = "=";
const DEFAULT = "*";
const MAX_REPLACED = 8;

export function hashValue(value: unknown): string {
  const text = isEmpty(value) ? "" : JSON.stringify(value);
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export const stampOf = (deviceId: string, seq: number): string => `${deviceId}:${seq}`;

/** Sequence numbers follow the clock of their device, so this is also a date. */
export function parseStamp(stamp: string): { device: string; seq: number } {
  const colon = stamp.lastIndexOf(":");
  return colon < 0 ? { device: "", seq: 0 } : { device: stamp.slice(0, colon), seq: Number(stamp.slice(colon + 1)) || 0 };
}

function compareStamps(a: string, b: string): number {
  const x = parseStamp(a), y = parseStamp(b);
  return x.seq - y.seq || (x.device < y.device ? -1 : x.device > y.device ? 1 : 0);
}

export function baselineState(f: Fields): EntityState {
  return { f: { ...f }, s: { [DEFAULT]: BASELINE }, v: {} };
}

export const stampFor = (state: EventVersions, name: string): string => state.s[name] ?? state.s[DEFAULT] ?? BASELINE;

const clone = (state: EntityState): EntityState => ({
  ...state,
  f: { ...state.f }, s: { ...state.s }, v: { ...state.v },
  x: state.x && { ...state.x }, o: state.o && { ...state.o }, c: state.c && { ...state.c },
  l: state.l && { ...state.l },
});

function noteReplaced(state: EntityState, name: string, value: any): void {
  // An empty value counts too, where it decides whether there is a conflict.
  if (name === "dateModified" || isEmpty(value) && settlesItself(name)) return;
  const list = (state.o ||= {})[name] || [];
  const hash = hashValue(value);
  if (list.includes(hash)) return;
  const next = [...list, hash];
  // Keep the first one: it is the baseline other devices may still have.
  state.o[name] = next.length > MAX_REPLACED ? [next[0], ...next.slice(2)] : next;
}

/**
 * Values where a conflict would only bother the user: sets (a concurrent add
 * and remove of a tag keeps the tag), dates, and technical data.
 */
function settlesItself(name: string): boolean {
  return /^[tcr]:/.test(name) ||
    ["dateAdded", "dateModified", "hash", "erased", "linkMode", "contentType", "charset", "filename", "path"].includes(name);
}

/** Total order, so that settling in any grouping gives the same result. */
function settle(name: string, a: Sibling, b: Sibling): Sibling {
  if (isEmpty(a.v) !== isEmpty(b.v)) return isEmpty(a.v) ? b : a;
  if (name === "dateAdded") return a.v <= b.v ? a : b;
  if (name === "dateModified") return a.v >= b.v ? a : b;
  const order = compareStamps(a.s, b.s) || (hashValue(a.v) < hashValue(b.v) ? -1 : 1);
  return order > 0 ? a : b;
}

const withoutFieldMode = (creators: any): string =>
  JSON.stringify((Array.isArray(creators) ? creators : []).map(({ fieldMode: _, ...rest }) => rest));

/** 0.1.11 drops the single-field mark of institution names. */
const richer = (a: Sibling, b: Sibling): Sibling =>
  JSON.stringify(a.v ?? "").length >= JSON.stringify(b.v ?? "").length ? a : b;

/** Would choosing between these two matter to the user? */
function equivalent(name: string, a: any, b: any): boolean {
  return sameValue(a, b) || settlesItself(name) || (name === "creators" && withoutFieldMode(a) === withoutFieldMode(b));
}

/** The values the user has to choose from, without the one in the library. */
export function conflictsOf(state: EntityState): Record<string, Sibling[]> | null {
  const result: Record<string, Sibling[]> = {};
  for (const [name, siblings] of Object.entries(state.x || {})) {
    const distinct = siblings.filter((e, i) => !equivalent(name, e.v, state.f[name]) &&
      siblings.findIndex(other => equivalent(name, other.v, e.v)) === i);
    if (distinct.length) result[name] = distinct;
  }
  return Object.keys(result).length ? result : null;
}

const sameElement = (a: Sibling, b: Sibling): boolean => a.s === b.s && sameValue(a.v, b.v);

/**
 * All values of a name. One that is not mentioned at all is empty on every
 * device that created the entity: two may have done so independently.
 */
function elements(state: EntityState, name: string): Sibling[] {
  const mentioned = name in state.f || name in state.s || !!state.x?.[name];
  const others = mentioned ? state.x?.[name] || [] : (state.x?.[DEFAULT] || []).map(({ s }) => ({ v: undefined, s }));
  return [{ v: state.f[name], s: stampFor(state, name) }, ...others];
}

/** Did `state` already include this value (and possibly replace it)? */
function includes(state: EntityState, name: string, element: Sibling): boolean {
  if (element.s === BASELINE) return !!state.o?.[name]?.includes(hashValue(element.v));
  const { device, seq } = parseStamp(element.s);
  return (state.v[device] ?? -1) >= seq;
}

/**
 * Store all concurrent values and choose the one for the library: `shown` if
 * the user has to decide. None is dropped, not even an equal one: that two
 * devices wrote the same is needed to judge what a third one had seen.
 */
function store(state: EntityState, name: string, values: Sibling[], shown: any): void {
  let left = values.filter((e, i) => values.findIndex(other => sameElement(e, other)) === i);
  if (left.length > 1) left = left.filter(e => !(e.s === BASELINE && isEmpty(e.v)));
  left.sort((a, b) => compareStamps(b.s, a.s) || (hashValue(a.v) < hashValue(b.v) ? -1 : 1));
  const candidates = settlesItself(name) ? left : left.filter(e => equivalent(name, e.v, shown));
  const first = candidates.length === 0 ? left[0]
    : candidates.reduce((a, b) => name === "creators" ? richer(a, b) : settle(name, a, b));
  if (isEmpty(first.v)) delete state.f[name];
  else state.f[name] = first.v;
  state.s[name] = first.s;
  const rest = left.filter(e => e !== first);
  if (rest.length) (state.x ||= {})[name] = rest;
  else if (state.x) delete state.x[name];
}

/** Drop what carries no information, so equal states have equal JSON. */
export function normalize(state: EntityState): EntityState {
  const sorted = (record: Record<string, any> | undefined, keep: (name: string) => boolean) => {
    const names = Object.keys(record || {}).filter(keep).sort();
    return names.length ? Object.fromEntries(names.map(name => [name, record![name]])) : undefined;
  };
  const base = stampFor(state, DEFAULT);
  const s = {
    [DEFAULT]: base,
    ...sorted(state.s, name => name !== DEFAULT && (state.s[name] !== base)),
  };
  // Empty everywhere since the creation: the same as not mentioned.
  const isDefault = (name: string) => name !== DEFAULT && isEmpty(state.f[name]) && !(name in s) &&
    state.x![name].every(e => isEmpty(e.v)) &&
    state.x![name].map(e => e.s).join() === (state.x![DEFAULT] || []).map(e => e.s).join();
  const used = new Set(Object.values(s));
  for (const siblings of Object.values(state.x || {})) for (const sibling of siblings) used.add(sibling.s);
  const out: EntityState = { f: sorted(state.f, name => !isEmpty(state.f[name])) || {}, s, v: sorted(state.v, () => true) || {} };
  const x = sorted(state.x, name => state.x![name].length > 0 && !isDefault(name));
  const o = sorted(state.o, name => state.o![name].length > 0);
  const c = sorted(state.c, stamp => {
    const { device, seq } = parseStamp(stamp);
    return used.has(stamp) || state.v[device] === seq;
  });
  const l = sorted(state.l, () => true);
  if (x) out.x = x;
  if (o) out.o = o;
  if (c) out.c = c;
  if (l) out.l = l;
  return out;
}

/** Comparable form of the part all devices share (not `f` versus `x`, not `l`). */
export function sharedForm(state: EntityState): string {
  const n = normalize(state);
  const values: Record<string, any> = {};
  for (const name of new Set([...Object.keys(n.f), ...Object.keys(n.s), ...Object.keys(n.x || {})])) {
    if (name === DEFAULT) continue;
    values[name] = elements(n, name).map(e => `${e.s} ${hashValue(e.v)}`).sort();
  }
  return JSON.stringify([n.s[DEFAULT], Object.keys(values).sort().map(name => [name, values[name]]), n.v]);
}

export function merge(mine: EntityState, theirs: EntityState): EntityState {
  const out = clone(mine);
  for (const [name, hashes] of Object.entries(theirs.o || {})) {
    const own = (out.o ||= {})[name] || [];
    const union = [...new Set([...own, ...hashes])];
    out.o[name] = union.length > MAX_REPLACED ? [union[0], ...union.slice(1 - MAX_REPLACED)] : union;
  }
  const names = new Set([DEFAULT, ...[mine, theirs].flatMap(state =>
    [...Object.keys(state.f), ...Object.keys(state.s), ...Object.keys(state.x || {})])]);
  for (const name of names) {
    const a = elements(mine, name), b = elements(theirs, name);
    let left = [
      ...a.filter(e => b.some(other => sameElement(e, other)) || !includes(theirs, name, e)),
      ...b.filter(e => !a.some(other => sameElement(e, other)) && !includes(mine, name, e)),
    ];
    if (left.length === 0) {
      // Both replaced the other's value. Only possible when the same 0.1.11
      // edit was understood differently here and there: take the newest.
      left = [[...a, ...b].reduce((x, y) => compareStamps(x.s, y.s) >= 0 ? x : y)];
    }
    for (const e of [...a, ...b]) if (!left.some(other => sameValue(other.v, e.v))) noteReplaced(out, name, e.v);
    store(out, name, left, mine.f[name]);
  }
  for (const [device, seq] of Object.entries(theirs.v)) out.v[device] = Math.max(out.v[device] ?? 0, seq);
  if (theirs.c) out.c = { ...theirs.c, ...out.c };
  return normalize(out);
}

/**
 * Two copies of a group come from zotero.org, which also brings them together
 * again. Values nobody edited are therefore no conflict there: an edit replaces
 * them, and two different ones stay as they are. Returns the versions to merge;
 * `replaced` collects values of `mine` the other device had never seen.
 */
export function alignGroupCopies(mine: EntityState, theirs: EntityState, replaced: Fields): [EntityState, EntityState] {
  const a = clone(mine), b = clone(theirs);
  for (const name of new Set([mine, theirs].flatMap(state => [...Object.keys(state.f), ...Object.keys(state.s)]))) {
    if (name === DEFAULT || isInternal(name) || sameValue(mine.f[name], theirs.f[name])) continue;
    const at = stampFor(mine, name), from = stampFor(theirs, name);
    if (at === BASELINE && from === BASELINE) {
      if (isEmpty(mine.f[name])) delete b.f[name];
      else b.f[name] = mine.f[name];
    } else if (from === BASELINE && name in mine.s) noteReplaced(a, name, theirs.f[name]);
    // Without a stamp of its own it only says that the whole item was recorded.
    else if (at === BASELINE && name in theirs.s && !theirs.o?.[name]?.includes(hashValue(mine.f[name]))) {
      if (isEmpty(theirs.f[name]) && settlesItself(name)) continue;
      noteReplaced(b, name, mine.f[name]);
      if (!isEmpty(mine.f[name]) && !settlesItself(name)) replaced[name] = mine.f[name];
    }
  }
  return [a, b];
}

/**
 * The sync state was lost. `seen` is what this device is known to have received
 * or sent, so where the library has something else, it was edited here and may
 * be unsent, unless `cloud` names it as a version that came after the seen one. Marked as such, the user is asked instead of getting the cloud's
 * value back. A tag or collection that is missing is not enough to say it was
 * removed. Null if nothing had to be marked.
 *
 * The stamps are of another "device" (see ownerOf): the library may also come
 * from a backup, so they do not claim to know this device's own later edits.
 */
export function markEditedSince(state: EntityState, seen: EntityState, cloud: EntityState, deviceId: string, seq: number): EntityState | null {
  const out = clone(state);
  const device = deviceId + REBUILT;
  let marked = false;
  const age = (name: string, value: any) => (cloud.o?.[name] || []).indexOf(hashValue(value));
  for (const name of new Set([...Object.keys(state.f), ...Object.keys(seen.f)])) {
    if (settlesItself(name) || stampFor(state, name) !== BASELINE) continue;
    if (elements(seen, name).some(e => equivalent(name, e.v, state.f[name]))) continue;
    if (age(name, seen.f[name]) >= 0 && age(name, state.f[name]) > age(name, seen.f[name])) continue;
    out.s[name] = stampOf(device, seq);
    out.v[device] = seq;
    marked = true;
  }
  return marked ? normalize(out) : null;
}

const REBUILT = "~";
/** The device that a stamp belongs to. */
export const ownerOf = (device: string): string => device.endsWith(REBUILT) ? device.slice(0, -1) : device;

/** Nobody has edited it since it was first seen. */
export const isUntouched = (state: EntityState): boolean =>
  stampFor(state, DEFAULT) === BASELINE && Object.values(state.s).every(stamp => stamp === BASELINE);

// --- Local edits ---

/** Values that show the user worked on the entity, not just filed it. */
const isContent = (name: string): boolean => !settlesItself(name) || name.startsWith("t:");

/** The user saw one value and replaced it. Values in conflict with it stay. */
function replaceShown(state: EntityState, name: string, value: any, stamp: string): void {
  const others = (state.x?.[name] || []).filter(e => !equivalent(name, e.v, state.f[name]));
  store(state, name, [{ v: value, s: stamp }, ...others], value);
}

/**
 * Record values this device has just changed. Editing something also confirms
 * that it exists, so a deletion elsewhere that did not know about the edit
 * becomes a conflict instead of hiding the work.
 */
export function edit(state: EntityState, changes: Fields, deviceId: string, seq: number): EntityState {
  const out = clone(state);
  const stamp = stampOf(deviceId, seq);
  for (const name of Object.keys(changes)) {
    noteReplaced(out, name, out.f[name]);
    replaceShown(out, name, changes[name], stamp);
    if (out.l) delete out.l[name];
  }
  if (!("deleted" in changes) && !out.f.deleted && Object.keys(changes).some(isContent)) {
    replaceShown(out, "deleted", undefined, stamp);
  }
  if ("deleted" in changes && !changes.deleted && out.f.erased) {
    delete out.f.erased;
    out.s.erased = stamp;
  }
  out.v[deviceId] = Math.max(out.v[deviceId] ?? 0, seq);
  return normalize(out);
}

export function newState(f: Fields, deviceId: string, seq: number): EntityState {
  return normalize({ f: { ...f }, s: { [DEFAULT]: stampOf(deviceId, seq) }, v: { [deviceId]: seq } });
}

/** Has `after` replaced an unedited value of `theirs` that `before` had not heard of? */
export function replacedBaselines(before: EntityState, theirs: EntityState, after: EntityState): boolean {
  return [...new Set([...Object.keys(theirs.f), ...Object.keys(theirs.x || {})])].some(name => name !== DEFAULT &&
    elements(theirs, name).some(e => e.s === BASELINE && !includes(before, name, e) && includes(after, name, e)));
}

/** The user decided: `value` replaces all versions known here. */
export function decide(state: EntityState, values: Fields, deviceId: string, seq: number): EntityState {
  const out = clone(state);
  for (const name of Object.keys(values)) {
    for (const e of elements(out, name)) if (!sameValue(e.v, values[name])) noteReplaced(out, name, e.v);
    store(out, name, [{ v: values[name], s: stampOf(deviceId, seq) }], values[name]);
    if (name === "deleted" && !values[name] && out.f.erased) {
      delete out.f.erased;
      out.s.erased = stampOf(deviceId, seq);
    }
  }
  out.v[deviceId] = Math.max(out.v[deviceId] ?? 0, seq);
  return normalize(out);
}

/** What the library should hold compared with what it holds. */
export function localChanges(state: EntityState, current: Fields): Fields | null {
  const changes: Fields = {};
  const names = new Set([...Object.keys(state.f), ...Object.keys(current), ...Object.keys(state.l || {})]);
  for (const name of names) {
    if (name === "hash" || name === "erased") continue;
    const expected = state.l && name in state.l ? state.l[name] : state.f[name];
    if (!sameValue(expected, current[name])) changes[name] = current[name];
  }
  // Zotero touches the date for changes that are not synced.
  return Object.keys(changes).some(name => name !== "dateModified") ? changes : null;
}

/** Remember where the library deviates from the state after applying it. */
export function withLibrary(state: EntityState, current: Fields): EntityState {
  const l: Fields = {};
  for (const name of new Set([...Object.keys(state.f), ...Object.keys(current)])) {
    if (name === "hash" || name === "erased") continue;
    if (!sameValue(state.f[name], current[name])) l[name] = current[name] ?? null;
  }
  const { l: _, ...rest } = state;
  return Object.keys(l).length ? { ...rest, l } : rest;
}

// --- Events of 0.1.11 / 0.1.12-rc.1 ---

/** Values of edits made with this version that `after` no longer has at all. */
export function oursGone(before: EntityState, after: EntityState): Fields {
  const gone: Fields = {};
  for (const name of Object.keys(before.f)) {
    if (["deleted", "dateAdded", "dateModified", "hash", "erased"].includes(name) || !isOurs(before, name)) continue;
    if (!elements(after, name).some(e => sameValue(e.v, before.f[name]))) gone[name] = before.f[name];
  }
  return gone;
}

/** The version with its history that came with an event, if there is a usable one. */
export function stateOf(event: ChangeEvent): EntityState | null {
  const { s, v, x, o, c } = event.sync || {} as EventVersions;
  if (!s || typeof s !== "object" || typeof s["*"] !== "string" || !v || typeof v !== "object") return null;
  const f = fromData(event.entityType as EntityType, event.entityKey, event.data).f;
  return { f, s, v, ...(x ? { x } : {}), ...(o ? { o } : {}), ...(c ? { c } : {}) };
}

/** Erased, and nobody objects. */
export const isGone = (state: EntityState): boolean =>
  !!state.f.deleted && !!state.f.erased && !conflictsOf(state)?.deleted;

/** Has a device that keeps versions edited this, as far as known here? */
export function hasOurEdits(state: EntityState): boolean {
  return Object.keys(state.s).some(name => isOurs(state, name));
}

/** The value comes from an edit made with this version or a later one. */
export function isOurs(state: EntityState, name: string): boolean {
  const stamp = stampFor(state, name);
  return stamp !== BASELINE && state.c?.[stamp] === undefined;
}

/**
 * Merge an event without versions. It holds the whole item, so which value was
 * edited has to be worked out: a value this device replaced earlier is an old
 * copy, not an edit. The event's vector clock tells which edits the sender had
 * seen. Between two such devices the newer edit wins, as it does on them.
 *
 * `joining`: this library has not been synced with that folder yet, so nobody
 * can have seen its values: a different value is a conflict.
 */
export function mergeLegacy(
  state: EntityState | undefined, event: ChangeEvent, parsed: ParsedData, myDevice: string, joining = false,
): EntityState {
  const device = event.deviceId;
  const clock = event.vectorClock || {};
  const counter = Number(clock[device]) || 0;
  let seq = Number(event.timestamp) || 0;
  if (!state) {
    if (event.type === "delete") return legacyState({ deleted: true }, device, seq, counter);
    return legacyState(parsed.f, device, seq, counter);
  }
  const known = state.v[device] ?? 0;
  if (seq <= known) {
    const lastCounter = state.c?.[stampOf(device, known)];
    if (lastCounter === undefined || counter <= lastCounter) return state; // already included
    seq = known + 1; // that computer's clock was set back
  }

  const stamp = stampOf(device, seq);
  const out = clone(state);
  const seen = (s: string): boolean => {
    if (s === BASELINE) return !joining;
    const origin = parseStamp(s);
    if (origin.device === device) return true;
    return (Number(clock[origin.device]) || 0) >= (state.c?.[s] ?? origin.seq);
  };
  const apply = (name: string, value: any) => {
    const current = state.f[name], at = stampFor(state, name);
    if (sameValue(current, value) ||
        name === "creators" && withoutFieldMode(current) === withoutFieldMode(value)) {
      if (at === BASELINE && !isEmpty(current)) out.s[name] = stamp; // now its origin is known
      return;
    }
    if (name === "creators") value = keepFieldModes(value, current);
    const legacyOrigin = state.c?.[at] !== undefined && parseStamp(at).device !== myDevice;
    const replaced = state.o?.[name]?.includes(hashValue(value));
    let takes: boolean;
    if (at === BASELINE && event.type === "add" && !joining) {
      // A re-export of that library, not an edit.
      if (isEmpty(value) || replaced) return;
      takes = isEmpty(current);
    } else if (seen(at)) {
      // An edit made with a version like this one, and the sender comes back
      // with the value from before. 0.1.11 also counts edits as seen that it
      // has skipped, so this may be no decision at all.
      takes = !(replaced && isOurs(state, name) && !settlesItself(name));
    }
    else if (legacyOrigin) takes = seq > parseStamp(at).seq;
    else if (replaced || isEmpty(value) && settlesItself(name)) return;
    else if (settlesItself(name)) takes = isEmpty(current) && !state.o?.[name]?.length;
    else takes = false;

    const theirs: Sibling = { v: value, s: stamp };
    // Old versions never show the other values of a conflict.
    const others = (state.x?.[name] || []).filter(e => !seen(e.s) || e.s !== BASELINE && state.c?.[e.s] === undefined);
    if (takes) {
      noteReplaced(out, name, current);
      store(out, name, [theirs, ...others], value);
    } else if (legacyOrigin || settlesItself(name)) noteReplaced(out, name, value);
    else store(out, name, [{ v: current, s: at }, theirs, ...others], current);
  };

  if (event.type === "delete") apply("deleted", true);
  else {
    for (const name of new Set([...Object.keys(state.f), ...Object.keys(parsed.f)])) {
      if (parsed.isKnown(name)) apply(name, parsed.f[name]);
      else if (isEmpty(state.f[name]) && !isEmpty(parsed.f[name]) && stampFor(state, name) === BASELINE) {
        out.f[name] = parsed.f[name];
      }
    }
    // That device deleted it (0.1.11 also says so for the Trash) and has it
    // again, or another old device went on editing it.
    const at = stampFor(state, "deleted");
    if (state.f.deleted && (state.c?.[at] !== undefined || parseStamp(at).device === device) && seq > parseStamp(at).seq) {
      noteReplaced(out, "deleted", true);
      store(out, "deleted", [{ v: undefined, s: stamp }], undefined);
    }
  }
  if (isEmpty(out.f.deleted) && out.f.erased) delete out.f.erased;
  if (parsed.f.hash && !sameValue(parsed.f.hash, state.f.hash)) {
    out.f.hash = parsed.f.hash;
    out.s.hash = stamp;
  }
  out.v[device] = seq;
  (out.c ||= {})[stamp] = counter;
  return normalize(out);
}

function legacyState(f: Fields, device: string, seq: number, counter: number): EntityState {
  const stamp = stampOf(device, seq);
  return normalize({ f: { ...f }, s: { [DEFAULT]: stamp }, v: { [device]: seq }, c: { [stamp]: counter } });
}

function keepFieldModes(creators: any, known: any): any {
  if (!Array.isArray(creators) || !Array.isArray(known)) return creators;
  const single = new Set(known.filter(c => c.fieldMode).map(c => c.lastName));
  return creators.map(c => !c.firstName && single.has(c.lastName) ? { ...c, fieldMode: 1 } : c);
}
