// bot.ts：啟動、白名單、每日推播
import { Bot } from "grammy";
import { getAccount, getSession, listAccountIds, LoginExpiredError, removeAccount, updateAccount } from "./account.ts";
import { commandList, commands, sendShop } from "./command.ts";
import { getShop } from "./shop.ts";

const MINUTE = 60_000;
const token = process.env.BOT_TOKEN;
if (!token) throw new Error("缺少 BOT_TOKEN");
const allowed = new Set((process.env.ALLOWED_IDS ?? "").split(",").map(Number).filter(Boolean));

const bot = new Bot(token);

// 只限私訊、只限白名單
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== "private" || !ctx.from) return;
  if (allowed.has(ctx.from.id)) return next();
  await ctx.reply(`你不在白名單內。你的 Telegram ID 是 ${ctx.from.id}，請交給管理者加入。`);
});
bot.use(commands);
bot.catch((e) => console.error("處理訊息失敗：", e.message));

// 每分鐘檢查一次，一個一個處理，不會同時對 Riot 發出大量請求
const retryAt = new Map<number, number>();

async function check(id: number): Promise<void> {
  const account = getAccount(id);
  if (!account || !allowed.has(id) || (retryAt.get(id) ?? 0) > Date.now()) return;
  try {
    if (account.notify && account.nextShopAt <= Date.now()) {
      const shop = await getShop(id);
      await sendShop(bot.api, id, shop);
      updateAccount(id, { nextShopAt: shop.resetAt + 1.5 * MINUTE }); // 商店刷新後 90 秒
    } else if (account.renewedAt + 6 * 60 * MINUTE <= Date.now()) {
      await getSession(id, true); // 每 6 小時續期，避免登入過期
    }
    retryAt.delete(id);
  } catch (e) {
    console.error(`帳號 ${id} 檢查失敗：`, (e as Error).message);
    if (e instanceof LoginExpiredError && getAccount(id) === account) {
      removeAccount(id);
      await bot.api.sendMessage(id, "⚠️ Riot 登入已失效，請用 /login 重新登入。").catch(() => {});
    } else {
      retryAt.set(id, Date.now() + 15 * MINUTE);
    }
  }
}

async function loop(): Promise<void> {
  for (const id of listAccountIds()) await check(id);
  setTimeout(loop, MINUTE);
}

await bot.api.setMyCommands(commandList);
void loop();
await bot.start({ onStart: (me) => console.log(`@${me.username} 已啟動`) });
