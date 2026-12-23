// shop.ts：抓每日商店，並查造型名稱與圖片
import { getSession } from "./account.ts";

const VP = "85ad13f7-3d1b-5128-9eb2-7cd8ee0b5741";
const PLATFORM = Buffer.from(JSON.stringify({
  platformType: "PC",
  platformOS: "Windows",
  platformOSVersion: "10.0.19042.1.256.64bit",
  platformChipset: "Unknown",
})).toString("base64");

export interface ShopItem { name: string; image: string | null; price: number | null }
export interface Shop { items: ShopItem[]; resetAt: number }

async function valorantApi(path: string): Promise<any> {
  const res = await fetch(`https://valorant-api.com/v1/${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`valorant-api.com 回傳 ${res.status}`);
  return ((await res.json()) as any).data;
}

export async function getSkin(uuid: string): Promise<{ name: string; image: string | null }> {
  try {
    const skin = await valorantApi(`weapons/skinlevels/${uuid}?language=zh-TW`);
    return { name: skin.displayName, image: skin.displayIcon };
  } catch {
    return { name: `未知造型（${uuid}）`, image: null };
  }
}

export async function getShop(id: number): Promise<Shop> {
  const { riotClientVersion } = await valorantApi("version");
  const call = async (force: boolean) => {
    const s = await getSession(id, force);
    const res = await fetch(`https://pd.${s.shard}.a.pvp.net/store/v3/storefront/${s.puuid}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${s.accessToken}`,
        "X-Riot-Entitlements-JWT": s.entitlements,
        "X-Riot-ClientVersion": riotClientVersion,
        "X-Riot-ClientPlatform": PLATFORM,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };

  let res = await call(false);
  if (res.body.errorCode === "BAD_CLAIMS") res = await call(true); // token 提早失效，續期再試一次
  if (res.body.errorCode === "SCHEDULED_DOWNTIME") throw new Error("Valorant 維護中");
  if (!res.ok) throw new Error(`商店回傳 ${res.status}`);

  const panel = res.body.SkinsPanelLayout;
  const items = await Promise.all(panel.SingleItemStoreOffers.map(async (offer: any) => ({
    ...(await getSkin(offer.OfferID)),
    price: offer.Cost?.[VP] ?? null,
  })));
  return { items, resetAt: Date.now() + panel.SingleItemOffersRemainingDurationInSeconds * 1000 };
}
