// command.ts：所有指令，以及商店訊息的排版
import { type Api, Composer, InlineKeyboard, InputMediaBuilder } from "grammy";
import {
  getAccount, login, LoginExpiredError, loginUrl, parseCode, removeAccount, updateAccount,
} from "./account.ts";
import { getShop, type Shop } from "./shop.ts";

export const commands = new Composer();

export const commandList = [
  { command: "shop", description: "查看今天的商店" },
  { command: "login", description: "登入 Riot 帳號" },
  { command: "notify", description: "開啟或關閉每日推播" },
  { command: "logout", description: "登出並刪除憑證" },
];

export async function sendShop(api: Api, chatId: number, shop: Shop): Promise<void> {
  const text = [
    `🛒 ${getAccount(chatId)?.name ?? ""} 的每日商店`,
    "",
    ...shop.items.map((i) => `• ${i.name}：${i.price ?? "?"} VP`),
  ].join("\n");
  const images = shop.items.flatMap((i) => (i.image ? [i.image] : []));
  if (images.length >= 2) {
    try {
      await api.sendMediaGroup(chatId, images.map((url, n) =>
        InputMediaBuilder.photo(url, n === 0 ? { caption: text } : {})));
      return;
    } catch {
      console.warn("圖片傳送失敗，改傳文字");
    }
  }
  await api.sendMessage(chatId, text);
}

commands.command(["start", "help"], (ctx) =>
  ctx.reply(commandList.map((c) => `/${c.command} ${c.description}`).join("\n")));

commands.command("login", (ctx) =>
  ctx.reply(
    [
      "1. 按下方按鈕，在 Riot 官方頁面登入",
      "2. 登入後會跳到打不開的頁面，這是正常的",
      "3. 立刻複製那個頁面的完整網址，貼到這裡（約 1 分鐘內有效）",
      "",
      "⚠️ 登入後，架設這個 bot 的人會持有你帳號的存取權。",
      "這不是 Riot 官方功能，不保證沒有帳號風險。",
      "用 /logout 可刪除憑證，改 Riot 密碼可讓它失效。",
    ].join("\n"),
    { reply_markup: new InlineKeyboard().url("前往 Riot 登入", loginUrl()) },
  ));

commands.command("shop", async (ctx) => {
  if (!getAccount(ctx.chat.id)) return ctx.reply("請先用 /login 登入。");
  try {
    await sendShop(ctx.api, ctx.chat.id, await getShop(ctx.chat.id));
  } catch (e) {
    if (e instanceof LoginExpiredError) return ctx.reply("登入已失效，請用 /login 重新登入。");
    console.error("查詢商店失敗：", (e as Error).message);
    await ctx.reply("暫時查不到商店，請稍後再試。");
  }
});

commands.command("notify", (ctx) => {
  const account = getAccount(ctx.chat.id);
  if (!account) return ctx.reply("請先用 /login 登入。");
  updateAccount(ctx.chat.id, { notify: !account.notify });
  return ctx.reply(account.notify ? "🔔 已開啟每日推播" : "🔕 已關閉每日推播");
});

commands.command("logout", (ctx) =>
  ctx.reply(removeAccount(ctx.chat.id) ? "已刪除你的登入憑證。" : "你還沒有登入。"));

// 使用者貼上登入後的網址
commands.on("message:text", async (ctx) => {
  const code = parseCode(ctx.message.text);
  if (!code) return ctx.reply("看不懂這則訊息，輸入 /help 查看指令。");
  await ctx.deleteMessage().catch(() => {}); // 網址含一次性代碼，看完就刪
  try {
    const session = await login(ctx.chat.id, code);
    await ctx.reply(`✅ 已登入 ${session.name}，稍後會傳今天的商店給你。`);
  } catch (e) {
    console.error("登入失敗：", (e as Error).message);
    await ctx.reply("登入失敗，代碼可能過期了，請用 /login 再試一次。");
  }
});
