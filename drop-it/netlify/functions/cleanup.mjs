// Runs every minute and deletes anything older than its 2-minute lifetime.
import { getStore } from "@netlify/blobs";

export const config = { schedule: "* * * * *" };

export default async function cleanup() {
  const s = getStore({ name: "drop-it", consistency: "strong" });
  const now = Date.now();
  let removed = 0;

  const { blobs: metaBlobs } = await s.list({ prefix: "meta/" });
  const metaKeys = metaBlobs.map((blob) => blob.key);

  await Promise.allSettled(
    metaKeys.map(async (key) => {
      try {
        const raw = await s.get(key, { type: "text" });
        if (!raw) return;
        const meta = JSON.parse(raw);
        if (!meta || meta.expiresAt <= now) {
          await s.delete(key);
          if (meta && meta.dataKey) await s.delete(meta.dataKey);
          removed++;
        }
      } catch {
        await s.delete(key).catch(() => {});
        removed++;
      }
    })
  );

  // Orphaned payloads (data keys carry their expiry timestamp).
  const { blobs: dataBlobs } = await s.list({ prefix: "data/" });
  const dataKeys = dataBlobs.map((blob) => blob.key);

  await Promise.allSettled(
    dataKeys.map(async (key) => {
      const expiresAt = Number(key.slice(5).split("-")[0]);
      if (Number.isFinite(expiresAt) && expiresAt <= now) {
        await s.delete(key);
        removed++;
      }
    })
  );

  console.log(`drop-it cleanup: removed ${removed} expired item(s)`);
}
