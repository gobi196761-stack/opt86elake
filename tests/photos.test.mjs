import { test } from "node:test";
import assert from "node:assert/strict";
import { photos } from "../api/photos.js";
import { readSheet } from "../api/read-sheet.js";

// Pieni muistissa toimiva tietokanta: ref(polku).get()/push()/update() ja juuren monipolkupäivitys
function fakeDb(initial) {
  const state = structuredClone(initial);
  const parts = path => (path || "").split("/").filter(Boolean);
  const read = path => parts(path).reduce((node, k) => (node == null ? undefined : node[k]), state);
  const write = (path, value) => {
    const ks = parts(path), last = ks.pop();
    let node = state;
    for (const k of ks) node = node[k] ??= {};
    if (value === null) delete node[last]; else node[last] = structuredClone(value);
  };
  let n = 0;
  const ref = (path = "") => ({
    key: parts(path).at(-1),
    get: async () => ({ val: () => structuredClone(read(path) ?? null) }),
    push: () => ref(`${path}/photo${++n}`),
    update: async values => { for (const [k, v] of Object.entries(values)) write(`${path}/${k}`, v); },
    remove: async () => write(path, null),
  });
  return { ref, state };
}

const auth = { verifyIdToken: async t => {
  if (t === "bad") throw new Error("bad");
  return { uid: t, firebase: { sign_in_provider: t === "visitor" ? "anonymous" : "password" } };
} };
const image = "aGVsbG8=";

function setup() {
  const db = fakeDb({
    Config: { AdminUids: { admin: true, admin2: true } },
    Users: { admin2: { nimi: "Ukkola Jorma" } },
    PushSubs: { admin: { s1: { endpoint: "https://push/a", p256dh: "k", auth: "a" } }, admin2: { s2: { endpoint: "https://push/b" } }, player: { s3: { endpoint: "https://push/p" } } },
  });
  const pushes = [];
  const sendPush = async (sub, payload) => { pushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); };
  const call = (idToken, method, extra = {}) => photos({ db, auth, sendPush, idToken, method, now: 1000, ...extra });
  return { db, pushes, call };
}

test("photos: ylläpitäjä lähettää kuvan, se tallennetaan ja muut ylläpitäjät saavat ilmoituksen", async () => {
  const { db, pushes, call } = setup();
  assert.equal((await call("player", "POST", { body: { action: "upload", image, mediaType: "image/jpeg" } })).status, 403);
  const res = await call("admin2", "POST", { body: { action: "upload", image, mediaType: "image/jpeg" } });
  assert.equal(res.status, 200);
  const id = res.data.id;
  assert.deepEqual(db.state.Photos[id], { uid: "admin2", nimi: "Ukkola Jorma", aika: 1000, status: "new" });
  assert.deepEqual(db.state.PhotoImages[id], { image, mediaType: "image/jpeg" });
  // Vain muiden ylläpitäjien tilauksiin, ei lähettäjälle eikä pelaajille
  assert.deepEqual(pushes.map(p => p.endpoint), ["https://push/a"]);
  assert.equal(pushes[0].payload.url, `/dashboard.html?photo=${id}`);
  assert.match(pushes[0].payload.body, /Ukkola Jorma/);
});

test("photos: ylläpitäjä listaa, avaa ja merkitsee käsitellyksi; read-sheet lukee tallennetun kuvan", async () => {
  const { db, call } = setup();
  const { data: { id } } = await call("admin2", "POST", { body: { action: "upload", image, mediaType: "image/jpeg" } });

  assert.equal((await call("player", "GET")).status, 403);
  assert.deepEqual((await call("admin", "GET")).data, { photos: [{ id, nimi: "Ukkola Jorma", aika: 1000 }] });
  const one = await call("admin", "GET", { query: { id } });
  assert.equal(one.data.image, image);

  let readWith;
  const read = async args => { readWith = args; return { sheets: [] }; };
  assert.equal((await readSheet({ db, auth, read, idToken: "admin", body: { photoId: id } })).status, 200);
  assert.equal(readWith.image, image);

  assert.equal((await call("admin", "POST", { body: { action: "done", id } })).status, 200);
  assert.equal(db.state.Photos[id].status, "done");
  assert.equal(db.state.PhotoImages?.[id], undefined);
  assert.deepEqual((await call("admin", "GET")).data, { photos: [] });
  assert.equal((await call("admin", "GET", { query: { id } })).status, 410);

  assert.equal((await call("admin", "POST", { body: { action: "delete", id } })).status, 200);
  assert.equal(db.state.Photos[id], undefined);
});

test("photos: tunnistus, vierailija, viallinen kuva ja odottavien kuvien raja", async () => {
  const { db, call } = setup();
  const upload = { action: "upload", image, mediaType: "image/jpeg" };
  assert.equal((await call(null, "POST", { body: upload })).status, 401);
  assert.equal((await call("bad", "POST", { body: upload })).status, 401);
  assert.equal((await call("visitor", "POST", { body: upload })).status, 403);
  assert.equal((await call("admin2", "POST", { body: { ...upload, mediaType: "text/html" } })).status, 400);
  assert.equal((await call("admin", "GET", { query: { id: "a/b" } })).status, 400);
  for (let i = 0; i < 20; i++) assert.equal((await call("admin2", "POST", { body: upload })).status, 200);
  assert.equal((await call("admin2", "POST", { body: upload })).status, 429);
  assert.equal(Object.keys(db.state.Photos).length, 20);
});
