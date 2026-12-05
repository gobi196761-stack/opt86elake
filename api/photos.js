// Vercel Serverless Function: photos
// Tulospöytäkirjojen kuvat: kirjautunut pelaaja lähettää kuvan, se tallennetaan tietokantaan
// ja ylläpitäjät saavat push-ilmoituksen. Ylläpitäjä avaa kuvan, analysoi sen (api/read-sheet)
// ja merkitsee käsitellyksi.
//   POST { action: "upload", image, mediaType }  kirjautunut pelaaja (ei vierailija)
//   GET                                          ylläpitäjä: käsittelemättömät kuvat (ilman kuvadataa)
//   GET ?id=<kuva>                               ylläpitäjä: yksi kuva kuvadatoineen
//   POST { action: "done" | "delete", id }       ylläpitäjä: käsitelty (kuvadata poistetaan) / poista
// Tietokannassa: Photos/{id} = { uid, nimi, aika, status }, PhotoImages/{id} = { image, mediaType }.
// Säännöt eivät anna selaimille pääsyä näihin; kaikki kulkee tämän funktion kautta.
import { bearerToken, readJson, send } from "../lib/http.js";
import { pushToUids } from "../lib/push.js";

export const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const MAX_IMAGE_LENGTH = 4_000_000;   // base64-merkkiä (Vercelin pyyntöraja on 4,5 Mt)
const MAX_PENDING = 20;
const ID = /^[^.#$\[\]\/]{1,100}$/;

export async function photos({ db, auth, sendPush, idToken, method, query = {}, body = {}, now = Date.now() }) {
  if (!idToken) return { status: 401, data: { error: "Missing ID token" } };
  let user;
  try {
    user = await auth.verifyIdToken(idToken);
  } catch {
    return { status: 401, data: { error: "Invalid ID token" } };
  }
  if (user.firebase && user.firebase.sign_in_provider === "anonymous") {
    return { status: 403, data: { error: "Visitors cannot send photos" } };
  }
  const isAdmin = (await db.ref(`Config/AdminUids/${user.uid}`).get()).val() === true;

  if (method === "POST" && body.action === "upload") {
    const { image, mediaType } = body;
    if (typeof image !== "string" || !image || image.length > MAX_IMAGE_LENGTH || !MEDIA_TYPES.includes(mediaType)) {
      return { status: 400, data: { error: "Invalid image" } };
    }
    const all = (await db.ref("Photos").get()).val() || {};
    if (Object.values(all).filter(p => p && p.status === "new").length >= MAX_PENDING) {
      return { status: 429, data: { error: "Too many photos waiting for the administrator" } };
    }
    const nimi = (await db.ref(`Users/${user.uid}/nimi`).get()).val() || "Unknown";
    const ref = db.ref("Photos").push();
    await db.ref().update({
      [`Photos/${ref.key}`]: { uid: user.uid, nimi, aika: now, status: "new" },
      [`PhotoImages/${ref.key}`]: { image, mediaType },
    });
    const admins = Object.entries((await db.ref("Config/AdminUids").get()).val() || {})
      .filter(([uid, on]) => on === true && uid !== user.uid).map(([uid]) => uid);
    const result = await pushToUids(db, sendPush, admins, {
      title: "📷 New results photo",
      body: `${nimi} sent a photo of the results`,
      url: `/dashboard.html?photo=${encodeURIComponent(ref.key)}`,
      tag: `photo-${ref.key}`,
    });
    return { status: 200, data: { id: ref.key, notified: result.sent } };
  }

  if (!isAdmin) return { status: 403, data: { error: "Administrators only" } };

  if (method === "GET" && !query.id) {
    const all = (await db.ref("Photos").get()).val() || {};
    const list = Object.entries(all)
      .filter(([, p]) => p && p.status === "new")
      .map(([id, p]) => ({ id, nimi: p.nimi, aika: p.aika }))
      .sort((a, b) => b.aika - a.aika);
    return { status: 200, data: { photos: list } };
  }

  const id = method === "GET" ? query.id : body.id;
  if (typeof id !== "string" || !ID.test(id)) return { status: 400, data: { error: "Invalid photo id" } };
  const photo = (await db.ref(`Photos/${id}`).get()).val();
  if (!photo) return { status: 404, data: { error: "Photo not found" } };

  if (method === "GET") {
    const img = (await db.ref(`PhotoImages/${id}`).get()).val();
    if (!img) return { status: 410, data: { error: "The photo has already been processed" } };
    return { status: 200, data: { id, nimi: photo.nimi, aika: photo.aika, status: photo.status, ...img } };
  }
  if (method === "POST" && body.action === "done") {
    await db.ref().update({ [`Photos/${id}/status`]: "done", [`PhotoImages/${id}`]: null });
    return { status: 200, data: { id, status: "done" } };
  }
  if (method === "POST" && body.action === "delete") {
    await db.ref().update({ [`Photos/${id}`]: null, [`PhotoImages/${id}`]: null });
    return { status: 200, data: { id, deleted: true } };
  }
  return { status: 400, data: { error: "Unknown action" } };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "GET or POST only" });
  let ConfigError = null;
  try {
    const { admin, ConfigError: CE } = await import("../lib/admin.js");
    ConfigError = CE;
    const { vapidKeys } = await import("../lib/vapid.js");
    const { default: webpush } = await import("web-push");
    const { db, auth } = admin();
    const keys = await vapidKeys(db);
    const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
    const vapidDetails = { subject: process.env.VAPID_SUBJECT || `https://${host}`, publicKey: keys.publicKey, privateKey: keys.privateKey };
    const sendPush = (subscription, payload) =>
      webpush.sendNotification(subscription, payload, { vapidDetails, TTL: 24 * 3600, urgency: "normal" });
    const query = Object.fromEntries(new URL(req.url, "http://localhost").searchParams);
    const body = req.method === "POST" ? await readJson(req) : {};
    const { status, data } = await photos({ db, auth, sendPush, idToken: bearerToken(req), method: req.method, query, body });
    return send(res, status, data);
  } catch (e) {
    console.error("photos:", e);
    return send(res, ConfigError && e instanceof ConfigError ? 503 : 500, { error: String(e.message || e) });
  }
}
