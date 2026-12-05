// Push-ilmoitus annetuille käyttäjille (PushSubs/{uid}/{tilaus}); vanhentuneet tilaukset poistetaan.
export async function pushToUids(db, sendPush, uids, payload) {
  const body = JSON.stringify(payload);
  let sent = 0, failed = 0, removed = 0;
  for (const uid of uids) {
    const subs = (await db.ref(`PushSubs/${uid}`).get()).val() || {};
    await Promise.all(Object.entries(subs).map(async ([id, s]) => {
      try {
        await sendPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body);
        sent++;
      } catch (e) {
        // 404/410: tilaus on vanhentunut (sovellus poistettu tai lupa peruttu)
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await db.ref(`PushSubs/${uid}/${id}`).remove();
          removed++;
        } else {
          console.error("push failed:", e && (e.statusCode || e.message));
          failed++;
        }
      }
    }));
  }
  return { sent, failed, removed };
}
