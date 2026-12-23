// account.ts：Riot 登入、憑證加密保存、自動續期
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const FILE = "accounts.json";
const AUTH = "https://auth.riotgames.com";
const REDIRECT = "http://localhost/redirect";
const CLIENT_ID = "riot-client";

export interface Account {
  token: string; // 加密後的 refresh token
  name: string; // 遊戲名稱#標籤
  notify: boolean; // 是否每日推播
  nextShopAt: number; // 下次推播時間（毫秒）
  renewedAt: number; // 上次續期時間（毫秒）
}

export interface Session {
  accessToken: string;
  entitlements: string;
  puuid: string;
  name: string;
  shard: string;
  expiresAt: number;
}

/** 憑證已失效，必須重新登入（網路錯誤等暫時問題不會用這個） */
export class LoginExpiredError extends Error {}

// ---------- 加密 ----------

const key = Buffer.from(process.env.ACCOUNT_KEY ?? "", "hex");
if (key.length !== 32) throw new Error("ACCOUNT_KEY 必須是 64 個十六進位字元");

export function encrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function decrypt(text: string): string {
  const raw = Buffer.from(text, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

// ---------- 存檔（以 Telegram ID 為鍵） ----------

const accounts: Record<string, Account> = existsSync(FILE)
  ? JSON.parse(readFileSync(FILE, "utf8"))
  : {};
const sessions = new Map<number, Session>();
const pending = new Map<number, Promise<Session>>();

function save(): void {
  writeFileSync(FILE + ".tmp", JSON.stringify(accounts, null, 2), { mode: 0o600 });
  renameSync(FILE + ".tmp", FILE);
}

export const getAccount = (id: number): Account | undefined => accounts[id];
export const listAccountIds = (): number[] => Object.keys(accounts).map(Number);

export function updateAccount(id: number, patch: Partial<Account>): void {
  const account = accounts[id];
  if (!account) return;
  Object.assign(account, patch);
  save();
}

export function removeAccount(id: number): boolean {
  if (!accounts[id]) return false;
  delete accounts[id];
  sessions.delete(id);
  save();
  return true;
}

// ---------- 登入 ----------

/** Riot 官方登入頁。登入後會跳到打不開的 localhost 頁面，網址裡有一次性代碼。 */
export function loginUrl(): string {
  return `${AUTH}/authorize?` + new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "openid link ban lol_region account offline_access",
    nonce: randomBytes(16).toString("base64url"),
  });
}

/** 從貼上的網址取出代碼，不是登入網址就回傳 null */
export function parseCode(text: string): string | null {
  try {
    const url = new URL(text.trim());
    if (url.hostname !== "localhost" || url.pathname !== "/redirect") return null;
    return url.searchParams.get("code");
  } catch {
    return null;
  }
}

async function request(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const body: any = await res.json().catch(() => ({}));
  if (url === `${AUTH}/token` && [400, 401].includes(res.status) && body.error) {
    throw new LoginExpiredError(`Riot 拒絕登入（${body.error}）`);
  }
  if (!res.ok) throw new Error(`${new URL(url).hostname} 回傳 ${res.status}`);
  return body;
}

const requestToken = (form: Record<string, string>) =>
  request(`${AUTH}/token`, {
    method: "POST",
    body: new URLSearchParams({ ...form, client_id: CLIENT_ID }),
  });

async function createSession(tokens: any): Promise<Session> {
  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    "Content-Type": "application/json",
  };
  const [ent, user, geo] = await Promise.all([
    request("https://entitlements.auth.riotgames.com/api/token/v1", { method: "POST", headers, body: "{}" }),
    request(`${AUTH}/userinfo`, { headers }),
    request("https://riot-geo.pas.si.riotgames.com/pas/v1/product/valorant", {
      method: "PUT",
      headers,
      body: JSON.stringify({ id_token: tokens.id_token }),
    }),
  ]);
  const region: string = geo.affinities.live;
  return {
    accessToken: tokens.access_token,
    entitlements: ent.entitlements_token,
    puuid: user.sub,
    name: user.acct?.game_name ? `${user.acct.game_name}#${user.acct.tag_line}` : "未知玩家",
    shard: ["latam", "br"].includes(region) ? "na" : region,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  };
}

/** 第一次登入：用一次性代碼換憑證 */
export async function login(id: number, code: string): Promise<Session> {
  const tokens = await requestToken({ grant_type: "authorization_code", code, redirect_uri: REDIRECT });
  if (!tokens.refresh_token) throw new Error("Riot 沒有回傳 refresh token");
  const session = await createSession(tokens);
  accounts[id] = {
    token: encrypt(tokens.refresh_token),
    name: session.name,
    notify: true,
    nextShopAt: 0, // 0 = 下一輪檢查就推播
    renewedAt: Date.now(),
  };
  sessions.set(id, session);
  save();
  return session;
}

async function renew(id: number): Promise<Session> {
  const account = accounts[id];
  if (!account) throw new LoginExpiredError("尚未登入");
  const tokens = await requestToken({ grant_type: "refresh_token", refresh_token: decrypt(account.token) });
  // 續期途中使用者可能已經 /logout 或重新登入，這時不能覆蓋
  if (accounts[id] !== account) throw new Error("帳號狀態已變更，請再試一次");
  // Riot 可能換發新的 refresh token，要先存起來，後面失敗才不會弄丟
  if (tokens.refresh_token) account.token = encrypt(tokens.refresh_token);
  account.renewedAt = Date.now();
  save();
  const session = await createSession(tokens);
  if (accounts[id] === account) sessions.set(id, session);
  return session;
}

/** 取得可用的登入狀態，快過期就自動續期。同一人同時只會續期一次。 */
export function getSession(id: number, force = false): Promise<Session> {
  const cached = sessions.get(id);
  if (!force && cached && cached.expiresAt - 5 * 60_000 > Date.now()) return Promise.resolve(cached);
  let job = pending.get(id);
  if (!job) {
    job = renew(id).finally(() => pending.delete(id));
    pending.set(id, job);
  }
  return job;
}
