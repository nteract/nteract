import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSessionKeyring, SERVER_SESSION_ABSOLUTE_SECONDS } from "@nteract/session";
import { OAUTH_REFRESH_SECONDS } from "../shared/oauth-grant.mjs";
import {
  DEFAULT_OVERLAP_DAYS,
  OAUTH_OVERLAP_DAYS,
  SESSION_OVERLAP_DAYS,
  main,
  parseKeyring,
  retireKeyring,
  rotateKeyring,
  seedKeyring,
} from "./session-keys.mjs";

const A = "a".repeat(32);
const B = "b".repeat(48);
const C = "c".repeat(40);
const D = "d".repeat(33);
const NOW = Date.parse("2026-11-06T08:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

test("the helper and the Worker accept and refuse the same keyrings", () => {
  const cases = [
    { active: "k1", keys: { k1: A } },
    { active: "k2", keys: { k1: A, k2: B }, activated_at: { k2: "2026-11-06T00:00:00Z" } },
    { active: "key_4-x", keys: { k1: A, k2: B, k3: C, "key_4-x": D } },
    { active: "k1", keys: { k1: A, k2: B, k3: C, k4: D, k5: A + "e" } },
    { active: "k1", keys: {} },
    { active: "k.1", keys: { "k.1": A } },
    { active: "k1", keys: { k1: "x".repeat(31) } },
    { active: "k1", keys: { k1: "é".repeat(16) } },
    { active: "k1", keys: { k1: "é".repeat(15) } },
    { active: "k1", keys: { k1: ` ${A}` } },
    { active: "k1", keys: { k1: A, k2: A } },
    { active: "k3", keys: { k1: A } },
    { keys: { k1: A } },
    { active: "k1", keys: { k1: A }, extra: true },
    { active: "k1", keys: { k1: A }, activated_at: { k1: "later" } },
    { active: "k1", keys: { k1: A }, activated_at: { k9: "2026-11-06T00:00:00Z" } },
    { active: "k1", keys: { k1: 1 } },
    [],
    "k1",
  ];
  const accepts = (parse, text) => {
    try {
      parse(text);
      return true;
    } catch {
      return false;
    }
  };
  for (const value of [...cases.map((value) => JSON.stringify(value)), "{"])
    assert.equal(
      accepts(parseKeyring, value),
      accepts(parseSessionKeyring, value),
      `both validators agree on ${value}`,
    );
});

test("the overlap constants match the session and OAuth grant lifetimes they stand for", () => {
  assert.equal(SESSION_OVERLAP_DAYS * DAY, SERVER_SESSION_ABSOLUTE_SECONDS * 1000);
  assert.equal(OAUTH_OVERLAP_DAYS * DAY, OAUTH_REFRESH_SECONDS * 1000);
  assert.equal(DEFAULT_OVERLAP_DAYS, OAUTH_OVERLAP_DAYS);
});

test("rotate seeds k1 from the single secret, adds the next kid and makes it active", () => {
  const seeded = seedKeyring(A);
  assert.deepEqual(seeded, { active: "k1", keys: { k1: A } });
  assert.throws(() => seedKeyring(`${A}\n`), /surrounding whitespace/);
  const { keyring, change } = rotateKeyring(seeded, { secret: B, now: NOW, from: "k1" });
  assert.deepEqual(keyring, {
    active: "k2",
    keys: { k1: A, k2: B },
    activated_at: { k2: "2026-11-06T08:00:00.000Z" },
  });
  assert.deepEqual(change, { rotated: { from: "k1", to: "k2" } });
  const again = rotateKeyring(keyring, { secret: C, now: NOW + DAY });
  assert.equal(again.keyring.active, "k3");
  assert.deepEqual(Object.keys(again.keyring.keys), ["k1", "k2", "k3"]);
});

test("rotate refuses a stale fence, a fifth key and a reused secret", () => {
  const keyring = { active: "k2", keys: { k1: A, k2: B } };
  assert.throws(
    () => rotateKeyring(keyring, { secret: C, now: NOW, from: "k1" }),
    /active key is k2, not k1/,
  );
  const full = { active: "k4", keys: { k1: A, k2: B, k3: C, k4: D } };
  assert.throws(() => rotateKeyring(full, { secret: A + "x", now: NOW }), /retire one first/);
  assert.throws(() => rotateKeyring(keyring, { secret: A, now: NOW }), /share a secret/);
});

test("retire waits the overlap after the Worker began signing with the active key", () => {
  const keyring = { active: "k2", keys: { k1: A, k2: B } };
  const signing = new Date(NOW).toISOString();
  for (const [overlapDays, due] of [
    [7, "2026-11-13T08:00:00.000Z"],
    [30, "2026-12-06T08:00:00.000Z"],
  ]) {
    assert.throws(
      () =>
        retireKeyring(keyring, {
          now: NOW + overlapDays * DAY - 1,
          activatedAt: signing,
          overlapDays,
        }),
      new RegExp(`Values signed with k1 may stay in use until ${due}`),
    );
    const retired = retireKeyring(keyring, {
      now: NOW + overlapDays * DAY,
      activatedAt: signing,
      overlapDays,
    });
    assert.deepEqual(retired.keyring, { active: "k2", keys: { k2: B } });
    assert.deepEqual(retired.change, { retired: ["k1"] });
  }
  // The default overlap is the OAuth grant lifetime.
  assert.throws(() => retireKeyring(keyring, { now: NOW + 8 * DAY, activatedAt: signing }));
  assert.deepEqual(retireKeyring({ active: "k2", keys: { k2: B } }, { now: NOW }).change, {
    retired: [],
    nothing_to_do: true,
  });
  assert.deepEqual(Object.keys(retireKeyring(keyring, { now: NOW, force: true }).keyring.keys), [
    "k2",
  ]);
});

test("retire refuses the active key, an unknown kid, a stale fence and an unknown activation", () => {
  const keyring = { active: "k3", keys: { k1: A, k2: B, k3: C } };
  const activatedAt = new Date(NOW).toISOString();
  assert.throws(() => retireKeyring(keyring, { kid: "k3", now: NOW }), /Rotate to a new key/);
  assert.throws(() => retireKeyring(keyring, { kid: "k9", now: NOW }), /No key k9/);
  assert.throws(() => retireKeyring(keyring, { now: NOW, from: "k2" }), /not k2/);
  const one = retireKeyring(keyring, { kid: "k1", now: NOW + 30 * DAY, activatedAt });
  assert.deepEqual(Object.keys(one.keyring.keys), ["k2", "k3"]);
  assert.throws(() => retireKeyring(keyring, { now: NOW + 90 * DAY }), /--force/);
});

function memoryFs(files) {
  const writes = [];
  const open = new Map();
  let next = 3;
  return {
    files,
    writes,
    existsSync: (file) => Object.hasOwn(files, file),
    readFileSync: (file) => files[file],
    openSync(file, flags, mode) {
      const fd = next++;
      open.set(fd, { file, mode, synced: false, text: "" });
      return fd;
    },
    fchmodSync(fd, mode) {
      open.get(fd).mode = mode;
    },
    writeSync(fd, text) {
      open.get(fd).text += text;
    },
    fsyncSync(fd) {
      open.get(fd).synced = true;
    },
    closeSync(fd) {
      const { file, mode, synced, text } = open.get(fd);
      writes.push({ file, mode, synced });
      files[file] = text;
      open.delete(fd);
    },
    renameSync(from, to) {
      files[to] = files[from];
      delete files[from];
    },
  };
}

test("rotate seeds a local keyring from the single secret and applies only against the planned kid", () => {
  const fs = memoryFs({ "/work/SECRET": A });
  const argv = ["rotate", "--file", "/work/KEYRING.json", "--secret-file", "/work/SECRET"];
  const random = () => B;
  const plan = main(argv, { fs, now: NOW, random });
  assert.deepEqual(plan, {
    before: { active: "k1", kids: ["k1"], source: "single secret" },
    after: { active: "k2", kids: ["k1", "k2"], activated_at: { k2: "2026-11-06T08:00:00.000Z" } },
    rotated: { from: "k1", to: "k2" },
    applied: false,
  });
  assert.deepEqual(fs.writes, []);
  assert.throws(() => main([...argv, "--apply"], { fs, now: NOW, random }), /--from ACTIVE_KID/);

  const applied = main([...argv, "--apply", "--from", "k1"], { fs, now: NOW, random });
  assert.equal(applied.applied, true);
  assert.deepEqual(fs.writes, [{ file: "/work/KEYRING.json.next", mode: 0o600, synced: true }]);
  assert.deepEqual(parseKeyring(fs.files["/work/KEYRING.json"]).keys, { k1: A, k2: B });
  assert.equal(fs.files["/work/SECRET"], A, "the single secret file is left as it was");
  for (const output of [plan, applied])
    assert.doesNotMatch(JSON.stringify(output), new RegExp(`${A}|${B}`));
  // A retry of the same apply finds k2 active and refuses to add a third key.
  assert.throws(
    () => main([...argv, "--apply", "--from", "k1"], { fs, now: NOW, random: () => C }),
    /active key is k2, not k1/,
  );
});

test("retire waits the overlap from the keyring's activated_at, then removes older keys", () => {
  const keyring = {
    active: "k2",
    keys: { k1: A, k2: B },
    activated_at: { k2: new Date(NOW).toISOString() },
  };
  const fs = memoryFs({ "/work/KEYRING.json": JSON.stringify(keyring) });
  const argv = ["retire", "--file", "/work/KEYRING.json"];
  const apply = [...argv, "--apply", "--from", "k2"];
  assert.throws(() => main(apply, { fs, now: NOW + 29 * DAY }), /until 2026-12-06T08:00:00.000Z/);
  const plan = main(argv, { fs, now: NOW + 30 * DAY });
  assert.equal(plan.signing_since, keyring.activated_at.k2);
  assert.equal(plan.retire_after, "2026-12-06T08:00:00.000Z");
  assert.equal(plan.overlap_days, 30);
  assert.equal(plan.applied, false);
  const done = main(apply, { fs, now: NOW + 30 * DAY });
  assert.deepEqual(done.retired, ["k1"]);
  assert.equal(done.applied, true);
  assert.deepEqual(Object.keys(parseKeyring(fs.files["/work/KEYRING.json"]).keys), ["k2"]);
  // A retry reports there is nothing left to retire.
  assert.deepEqual(main(apply, { fs, now: NOW + 30 * DAY }), {
    before: { active: "k2", kids: ["k2"], activated_at: keyring.activated_at, source: "keyring" },
    retired: [],
    nothing_to_do: true,
    applied: false,
  });
});

test("the CLI refuses unknown flags, a short overlap and neither keyring nor secret", () => {
  const fs = memoryFs({});
  assert.throws(() => main(["rotate", "--file", "/k"], { fs }), /no single secret/);
  assert.throws(() => main(["rotate", "--file", "/k", "--force"], { fs }), /Usage/);
  assert.throws(() => main(["retire", "--file", "/k", "--move-secret"], { fs }), /Usage/);
  assert.throws(() => main(["retire", "--file", "/k", "--installed", "/r"], { fs }), /Usage/);
  assert.throws(
    () => main(["retire", "--file", "/k", "--overlap-days", "6"], { fs }),
    /at least 7/,
  );
  assert.throws(() => main(["rotate"], { fs }), /Usage/);
  assert.throws(() => main(["shred", "--file", "/k"], { fs }), /Usage/);
});
