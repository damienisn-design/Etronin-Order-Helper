import { Telegraf, Markup, type Context } from "telegraf";
import { message } from "telegraf/filters";
import {
  appendRow,
  ensureSheetHeaders,
  generateId,
  getOrderByInvoiceNo,
  logInvoiceCopyRequest,
  sgTimestamp,
  updateOrderPaid,
  updatePaymentProof,
  type OrderSummary,
} from "./sheets.js";
import { logger } from "../lib/logger.js";

// ── Session ────────────────────────────────────────────────────────────────────
interface Session {
  state: string;
  data: Record<string, string>;
}

const sessions = new Map<number, Session>();

function getSession(userId: number): Session {
  if (!sessions.has(userId)) sessions.set(userId, { state: "IDLE", data: {} });
  return sessions.get(userId)!;
}

function setState(userId: number, state: string, data: Record<string, string> = {}) {
  const s = getSession(userId);
  s.state = state;
  s.data = { ...s.data, ...data };
}

function resetSession(userId: number) {
  sessions.set(userId, { state: "IDLE", data: {} });
}

// ── Validation ─────────────────────────────────────────────────────────────────
function isValidSGPhone(raw: string): boolean {
  const cleaned = raw.replace(/[\s\-\(\)]/g, "").replace(/^(\+65|65)/, "");
  return /^[89]\d{7}$/.test(cleaned);
}

function isValidName(text: string): boolean {
  return text.trim().length >= 3 && /[a-zA-Z]/.test(text);
}

// ── Speak to Staff categories ──────────────────────────────────────────────────
const SPEAK_CATEGORIES = [
  "💳 Payment Issue",
  "📄 Invoice Issue",
  "🚚 Delivery / Installation Issue",
  "📦 Product Question",
  "⚠️ Complaint",
  "💬 Others",
];

// ── Keyboards ──────────────────────────────────────────────────────────────────
// Staff Panel is intentionally NOT in the customer-facing menu.
// Staff actions (Mark as Paid) happen via inline buttons in the staff group chat.
const MAIN_MENU = Markup.keyboard([
  ["📤 Submit Payment Proof", "🔍 Check Order Status"],
  ["📄 Request Invoice Copy", "👨‍💼 Speak to Staff"],
  ["🆕 New Customer / No Order ID"],
]).resize();

const CANCEL_KB = Markup.keyboard([["❌ Cancel"]]).resize();
const NO_ORDER_ID_KB = Markup.keyboard([
  ["🆕 I don't have an Order ID"],
  ["❌ Cancel"],
]).resize();

function choiceKB(options: string[]) {
  const rows: string[][] = [];
  for (let i = 0; i < options.length; i += 2) rows.push(options.slice(i, i + 2));
  rows.push(["❌ Cancel"]);
  return Markup.keyboard(rows).resize();
}

// ── Helpers ────────────────────────────────────────────────────────────────────
async function sendMenu(ctx: Context, name?: string) {
  const greeting = name ? `Hello, ${name}! ` : "";
  await ctx.reply(
    `${greeting}How can I help you today? Please choose an option below. 👇`,
    MAIN_MENU,
  );
}

function safe(value: unknown, fallback = "-"): string {
  const s = String(value ?? "").trim();
  return s.length > 0 ? s : fallback;
}

function money(value: unknown): string {
  const s = safe(value, "");
  if (!s || s === "-") return "-";
  return s.startsWith("S$") ? s : `S$${s}`;
}

// Format order card for customer-facing output.
// Shows: Order ID, Name, Phone, Address, Products, Total Amount,
// Payment Status, Order Status, Delivery Status, Voucher Used, Voucher Amount, Notes.
// Email and Payment Method are intentionally excluded.
function formatOrderCard(order: OrderSummary): string {
  let msg = `📋 *Order Details*\n\n`;
  msg += `🔖 *Order ID:* \`${safe(order.invoiceNo)}\`\n`;
  msg += `👤 *Name:* ${safe(order.customerName)}\n`;
  msg += `📱 *Phone:* ${safe(order.phone)}\n`;
  if (order.address) msg += `🏠 *Address:* ${safe(order.address)}\n`;
  if (order.products) msg += `🛒 *Products:* ${safe(order.products)}\n`;
  msg += `💰 *Total Amount:* ${money(order.totalAmount)}\n`;
  msg += `📌 *Payment Status:* ${safe(order.paymentStatus)}\n`;
  if (order.orderStatus) msg += `📦 *Order Status:* ${safe(order.orderStatus)}\n`;
  if (order.deliveryStatus) msg += `🚚 *Delivery Status:* ${safe(order.deliveryStatus)}\n`;
  if (order.voucherUsed) msg += `🎟️ *Voucher Used:* ${safe(order.voucherUsed)}\n`;
  if (order.voucherAmount && order.voucherAmount !== "0") {
    msg += `💵 *Voucher Amount:* ${money(order.voucherAmount)}\n`;
  }
  if (order.notes) msg += `📝 *Notes:* ${safe(order.notes)}\n`;
  return msg;
}

// ── Staff access control ───────────────────────────────────────────────────────
// Set STAFF_USER_IDS as a comma-separated list of Telegram user IDs in secrets.
// Example: "123456789,987654321"
function isStaff(userId: number): boolean {
  const raw = process.env["STAFF_USER_IDS"] ?? "";
  if (!raw.trim()) return false;
  return raw
    .split(",")
    .map((id) => id.trim())
    .includes(String(userId));
}

// ── Staff order lookup ─────────────────────────────────────────────────────────
async function handleStaffLookup(ctx: Context, userId: number, text: string) {
  const invNo = text.trim().toUpperCase();
  let order: OrderSummary | null = null;
  try { order = await getOrderByInvoiceNo(invNo); } catch {}

  resetSession(userId);

  if (!order) {
    await ctx.reply(
      `❌ *Order not found*\n\nNo order with ID \`${invNo}\` exists in the sheet.\n\nCheck the ID and try \`/staff\` again.`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
    return;
  }

  // Staff see all fields — same set the customer sees plus no hiding of anything
  let msg = `🔍 *Staff Order Lookup*\n\n`;
  msg += `🔖 *Order ID:* \`${safe(order.invoiceNo)}\`\n`;
  msg += `👤 *Name:* ${safe(order.customerName)}\n`;
  msg += `📱 *Phone:* ${safe(order.phone)}\n`;
  if (order.address) msg += `🏠 *Address:* ${safe(order.address)}\n`;
  if (order.products) msg += `🛒 *Products:* ${safe(order.products)}\n`;
  msg += `💰 *Total Amount:* ${money(order.totalAmount)}\n`;
  msg += `📌 *Payment Status:* ${safe(order.paymentStatus)}\n`;
  msg += `📦 *Order Status:* ${safe(order.orderStatus, "Not set")}\n`;
  msg += `🚚 *Delivery Status:* ${safe(order.deliveryStatus, "Not set")}\n`;
  if (order.voucherUsed) msg += `🎟️ *Voucher Used:* ${safe(order.voucherUsed)}\n`;
  if (order.voucherAmount && order.voucherAmount !== "0") {
    msg += `💵 *Voucher Amount:* ${money(order.voucherAmount)}\n`;
  }
  msg += `📝 *Notes:* ${safe(order.notes, "None")}\n`;

  await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
}

// ── Flow handlers ──────────────────────────────────────────────────────────────

async function handleOrderStatus(ctx: Context, userId: number, text: string) {
  const invNo = text.trim().toUpperCase();
  let order: OrderSummary | null = null;
  try { order = await getOrderByInvoiceNo(invNo); } catch {}

  resetSession(userId);

  if (!order) {
    await ctx.reply(
      `❌ Order ID *${invNo}* was not found.\n\nPlease check your Order ID / Invoice ID (e.g. INV-0001) and try again, or tap *👨‍💼 Speak to Staff* for help.`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
    return;
  }
  await ctx.reply(formatOrderCard(order), { parse_mode: "Markdown", ...MAIN_MENU });
}

async function handleInvoiceCopy(ctx: Context, userId: number, text: string) {
  const invNo = text.trim().toUpperCase();
  let order: OrderSummary | null = null;
  try { order = await getOrderByInvoiceNo(invNo); } catch {}

  resetSession(userId);

  if (!order) {
    await ctx.reply(
      `❌ Order ID *${invNo}* was not found.\n\nPlease check your Order ID / Invoice ID and try again, or tap *👨‍💼 Speak to Staff* for help.`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
    return;
  }

  const ts = sgTimestamp();
  try { await logInvoiceCopyRequest(invNo, ts); } catch {}

  const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
  if (staffGroupId) {
    try {
      await ctx.telegram.sendMessage(
        staffGroupId,
        `📄 *Invoice Copy Requested*\n\nOrder ID: ${invNo}\nCustomer: ${safe(order.customerName)}\nPhone: ${safe(order.phone)}\nRequested at: ${ts}\n\nPlease resend the invoice to the customer.`,
        { parse_mode: "Markdown" },
      );
    } catch {}
  }

  let msg = `📄 *Invoice Copy Request Received*\n\n`;
  msg += formatOrderCard(order);
  msg += `\n\nYour request has been logged. Our staff will resend your invoice shortly.`;
  msg += `\n\nIf you need it urgently, please tap *👨‍💼 Speak to Staff*.`;
  await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
}

async function handlePayProof(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "PAY_PROOF_INVOICE": {
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}

      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease double-check your Order ID / Invoice ID (e.g. INV-0001) and try again.`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }

      setState(userId, "PAY_PROOF_PHOTO", { proofInvoiceNo: invNo });

      let summary = `📋 *Order Found*\n\n`;
      summary += `🔖 *Order ID:* \`${safe(order.invoiceNo)}\`\n`;
      summary += `👤 *Name:* ${safe(order.customerName)}\n`;
      summary += `📱 *Phone:* ${safe(order.phone)}\n`;
      if (order.address) summary += `🏠 *Address:* ${safe(order.address)}\n`;
      if (order.products) summary += `🛒 *Products:* ${safe(order.products)}\n`;
      summary += `💰 *Total Amount:* ${money(order.totalAmount)}\n`;
      summary += `📌 *Payment Status:* ${safe(order.paymentStatus)}\n\n`;
      summary += `Please upload your *PayNow / Bank Transfer payment screenshot* now. 📸`;
      await ctx.reply(summary, { parse_mode: "Markdown", ...CANCEL_KB });
      break;
    }
    case "PAY_PROOF_PHOTO": {
      await ctx.reply("📷 Please *upload a screenshot or photo* of your payment proof.", {
        parse_mode: "Markdown",
        ...CANCEL_KB,
      });
      break;
    }
  }
}

async function submitPaymentProof(
  ctx: Context,
  userId: number,
  session: Session,
  fileId: string,
) {
  const invoiceNo = session.data["proofInvoiceNo"] ?? "";
  const customerChatId = String(userId);

  try {
    const order = await getOrderByInvoiceNo(invoiceNo);
    if (!order) throw new Error("Order not found");

    const ts = sgTimestamp();
    await updatePaymentProof(invoiceNo, fileId, ts, customerChatId);

    const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
    if (staffGroupId) {
      const caption =
        `📤 *New Payment Proof Submitted*\n\n` +
        `Order ID: ${invoiceNo}\n` +
        `Customer: ${safe(order.customerName)}\n` +
        `Phone: ${safe(order.phone)}\n` +
        (order.products ? `Products: ${safe(order.products)}\n` : "") +
        `Total Amount: ${money(order.totalAmount)}\n` +
        `Status: Payment Proof Submitted - Awaiting Verification\n\n` +
        `*Action Required:*\n` +
        `Check this screenshot against the company PayNow / bank record. If correct, tap the button below.`;

      await ctx.telegram.sendPhoto(staffGroupId, fileId, {
        caption,
        parse_mode: "Markdown",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback("✅ Mark as Paid", `paid:${invoiceNo}`)],
        ]).reply_markup,
      });
    }

    resetSession(userId);
    await ctx.reply(
      `✅ *Payment proof submitted successfully!*\n\n` +
        `🔖 *Order ID:* \`${invoiceNo}\`\n` +
        `📌 *Status:* Payment Proof Submitted - Awaiting Verification\n\n` +
        `Our staff will verify your payment and update your order status. Thank you! 🙏`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to submit payment proof");
    await ctx.reply(
      "❌ Sorry, something went wrong submitting your proof. Please try again or contact us directly.",
      MAIN_MENU,
    );
    resetSession(userId);
  }
}

async function handleSpeakToStaff(
  ctx: Context,
  userId: number,
  text: string,
  session: Session,
) {
  switch (session.state) {
    case "SPEAK_ORDER_ID": {
      if (text === "🆕 I don't have an Order ID") {
        setState(userId, "SPEAK_NAME_NO_ORDER", { speakOrderId: "" });
        await ctx.reply(`Please enter your *full name*:`, { parse_mode: "Markdown", ...CANCEL_KB });
        return;
      }

      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}

      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease double-check your Order ID, or tap *I don't have an Order ID* to continue anyway.`,
          { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
        );
        return;
      }

      setState(userId, "SPEAK_CATEGORY", {
        speakOrderId: invNo,
        speakName: order.customerName,
        speakPhone: order.phone,
      });
      await ctx.reply(`What is your issue about?`, choiceKB(SPEAK_CATEGORIES));
      break;
    }

    case "SPEAK_NAME_NO_ORDER": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "SPEAK_PHONE_NO_ORDER", { speakName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown",
        ...CANCEL_KB,
      });
      break;
    }

    case "SPEAK_PHONE_NO_ORDER": {
      if (!isValidSGPhone(text)) {
        await ctx.reply(
          "❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).",
          CANCEL_KB,
        );
        return;
      }
      setState(userId, "SPEAK_CATEGORY", { speakPhone: text.trim() });
      await ctx.reply(`What is your issue about?`, choiceKB(SPEAK_CATEGORIES));
      break;
    }

    case "SPEAK_CATEGORY": {
      if (!SPEAK_CATEGORIES.includes(text)) {
        await ctx.reply("Please select a category from the options below:", choiceKB(SPEAK_CATEGORIES));
        return;
      }
      setState(userId, "SPEAK_MESSAGE", { speakCategory: text });
      await ctx.reply(
        `Please *type your message* and we will get back to you as soon as possible:`,
        { parse_mode: "Markdown", ...CANCEL_KB },
      );
      break;
    }

    case "SPEAK_MESSAGE": {
      const d = session.data;
      const ts = sgTimestamp();
      const ticketId = generateId("TKT");
      const orderId = d["speakOrderId"] ?? "";
      const category = d["speakCategory"] ?? "";
      const name = d["speakName"] ?? "Not provided";
      const phone = d["speakPhone"] ?? "Not provided";
      const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;

      // Staff Support sheet columns: Ticket ID | Date | Name | Phone | Category | Message | Photo | Status
      try {
        await appendRow("Staff Support", [
          ticketId,
          ts,
          name,
          phone,
          category,
          orderId ? `[${orderId}] ${text}` : text,
          "",
          "Issue Raised",
        ]);

        const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
        if (staffGroupId) {
          let staffMsg = `💬 *New Staff Support Ticket*\n\n`;
          staffMsg += `🎫 Ticket: ${ticketId}\n`;
          if (orderId) staffMsg += `🔖 Order ID: ${orderId}\n`;
          staffMsg += `👤 Customer: ${name}\n`;
          staffMsg += `📱 Phone: ${phone}\n`;
          staffMsg += `💬 Telegram: ${telegramUser}\n`;
          staffMsg += `📂 Category: ${category}\n`;
          staffMsg += `🗓 Time: ${ts}\n\n`;
          staffMsg += `*Message:*\n${text}`;
          await ctx.telegram.sendMessage(staffGroupId, staffMsg, { parse_mode: "Markdown" });
        }

        resetSession(userId);
        let confirmMsg = `✅ *Message sent to staff!*\n\n🎫 Ticket: \`${ticketId}\`\n`;
        if (orderId) confirmMsg += `🔖 Order ID: ${orderId}\n`;
        confirmMsg += `\nA staff member will contact you shortly. Thank you!`;
        await ctx.reply(confirmMsg, { parse_mode: "Markdown", ...MAIN_MENU });
      } catch (err) {
        logger.error({ err }, "Failed to save staff ticket");
        await ctx.reply("❌ Something went wrong. Please try again.", MAIN_MENU);
        resetSession(userId);
      }
      break;
    }
  }
}

async function handleNewCustomer(ctx: Context, userId: number) {
  const websiteUrl = process.env["WEBSITE_URL"] ?? "https://www.etroninhome.com.sg/";
  resetSession(userId);
  await ctx.reply(
    `🆕 *New Customer*\n\n` +
      `Please browse our products on our website first:\n🌐 ${websiteUrl}\n\n` +
      `After placing an order or receiving an invoice, come back here with your *Order ID / Invoice ID* for:\n` +
      `• 📤 Payment proof submission\n` +
      `• 📄 Invoice copy requests\n` +
      `• 🔍 Order status checks\n\n` +
      `Need to speak to staff right now? Tap the button below.`,
    {
      parse_mode: "Markdown",
      ...Markup.keyboard([["👨‍💼 Speak to Staff Anyway"], ["🔙 Back to Menu"]]).resize(),
    },
  );
  setState(userId, "NEW_CUST_MENU");
}

async function handleNewCustomerFlow(
  ctx: Context,
  userId: number,
  text: string,
  _session: Session,
) {
  switch (text) {
    case "👨‍💼 Speak to Staff Anyway":
      setState(userId, "NEW_CUST_NAME");
      await ctx.reply(`Please enter your *full name*:`, { parse_mode: "Markdown", ...CANCEL_KB });
      break;

    case "🔙 Back to Menu":
      resetSession(userId);
      await sendMenu(ctx);
      break;

    default: {
      const state = _session.state;

      if (state === "NEW_CUST_NAME") {
        if (!isValidName(text)) {
          await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
          return;
        }
        setState(userId, "NEW_CUST_PHONE", { ncName: text.trim() });
        await ctx.reply(`📱 What is your *Singapore phone number*?`, {
          parse_mode: "Markdown",
          ...CANCEL_KB,
        });
        return;
      }

      if (state === "NEW_CUST_PHONE") {
        if (!isValidSGPhone(text)) {
          await ctx.reply(
            "❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).",
            CANCEL_KB,
          );
          return;
        }
        setState(userId, "NEW_CUST_MESSAGE", { ncPhone: text.trim() });
        await ctx.reply(`💬 Please *type your message* for our staff:`, {
          parse_mode: "Markdown",
          ...CANCEL_KB,
        });
        return;
      }

      if (state === "NEW_CUST_MESSAGE") {
        const d = _session.data;
        const ts = sgTimestamp();
        const ticketId = generateId("TKT");
        const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;

        try {
          await appendRow("Staff Support", [
            ticketId,
            ts,
            d["ncName"] ?? "",
            d["ncPhone"] ?? "",
            "New Customer Enquiry",
            text,
            "",
            "Issue Raised",
          ]);

          const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
          if (staffGroupId) {
            await ctx.telegram.sendMessage(
              staffGroupId,
              `🆕 *New Customer Enquiry*\n\n` +
                `🎫 Ticket: ${ticketId}\n` +
                `👤 Name: ${d["ncName"] ?? ""}\n` +
                `📱 Phone: ${d["ncPhone"] ?? ""}\n` +
                `💬 Telegram: ${telegramUser}\n` +
                `🗓 Time: ${ts}\n\n` +
                `*Message:*\n${text}`,
              { parse_mode: "Markdown" },
            );
          }

          resetSession(userId);
          await ctx.reply(
            `✅ *Message sent!*\n\n🎫 Ticket: \`${ticketId}\`\n\nA staff member will contact you at *${d["ncPhone"] ?? ""}* as soon as possible. Thank you!`,
            { parse_mode: "Markdown", ...MAIN_MENU },
          );
        } catch (err) {
          logger.error({ err }, "Failed to save new customer ticket");
          await ctx.reply("❌ Something went wrong. Please try again.", MAIN_MENU);
          resetSession(userId);
        }
        return;
      }

      await sendMenu(ctx);
    }
  }
}

// ── Launch — all bot registration happens here ─────────────────────────────────
export async function startBot() {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  if (!token) {
    logger.warn("TELEGRAM_BOT_TOKEN is not set — Telegram bot will not start");
    return;
  }

  try {
    await ensureSheetHeaders();
    logger.info("Google Sheets initialized");
  } catch (err) {
    logger.warn({ err }, "Could not initialize Google Sheets — check GOOGLE_SERVICE_ACCOUNT_JSON");
  }

  const bot = new Telegraf(token);

  bot.start(async (ctx) => {
    await sendMenu(ctx);
  });

  // /staff command — restricted to users listed in STAFF_USER_IDS secret
  bot.command("staff", async (ctx) => {
    const userId = ctx.from.id;
    if (!isStaff(userId)) {
      await ctx.reply("⛔ You are not authorised to use this command.");
      return;
    }
    resetSession(userId);
    setState(userId, "STAFF_LOOKUP_ID");
    await ctx.reply(
      `🔍 *Staff Order Lookup*\n\nEnter the *Order ID / Invoice ID* to look up:`,
      { parse_mode: "Markdown", ...CANCEL_KB },
    );
  });

  // Photo handler — payment proof screenshots
  bot.on(message("photo"), async (ctx) => {
    const userId = ctx.from.id;
    const session = getSession(userId);
    const photo = ctx.message.photo[ctx.message.photo.length - 1]!;
    const fileId = photo.file_id;

    if (session.state === "PAY_PROOF_PHOTO") {
      await submitPaymentProof(ctx, userId, session, fileId);
    } else {
      await ctx.reply("📷 Photo received. Please use the menu to start a request.", MAIN_MENU);
    }
  });

  // Inline button: ✅ Mark as Paid (sent to staff group with each payment proof)
  bot.action(/^paid:(.+)$/, async (ctx) => {
    const invoiceNo = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();

    try {
      const customerChatId = await updateOrderPaid(invoiceNo, staffId, ts);

      try {
        const origCaption =
          ("caption" in (ctx.callbackQuery.message ?? {})
            ? (ctx.callbackQuery.message as { caption?: string }).caption
            : undefined) ?? "";
        await ctx.editMessageCaption(
          origCaption + `\n\n✅ *Marked as Paid* by ${staffId}\n🗓 ${ts}`,
          { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } },
        );
      } catch {
        // Non-fatal — message may already be edited
      }

      await ctx.answerCbQuery(`✅ ${invoiceNo} marked as Paid!`);

      if (customerChatId) {
        try {
          await ctx.telegram.sendMessage(
            customerChatId,
            `✅ *Payment Confirmed!*\n\n` +
              `Your payment for order *${invoiceNo}* has been verified and confirmed.\n\n` +
              `📦 Your order status has been updated to *Processing*.\n` +
              `Our team will contact you shortly to arrange delivery. Thank you! 🙏`,
            { parse_mode: "Markdown" },
          );
        } catch (notifyErr) {
          logger.warn({ notifyErr }, "Could not notify customer");
        }
      }
    } catch (err) {
      logger.error({ err }, "Failed to mark order as paid");
      await ctx.answerCbQuery("❌ Error updating — please try again.");
    }
  });

  // Main text handler
  bot.on(message("text"), async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();
    const session = getSession(userId);

    if (text === "❌ Cancel" || text === "🔙 Cancel") {
      resetSession(userId);
      await sendMenu(ctx);
      return;
    }

    if (session.state === "IDLE") {
      switch (text) {
        case "📤 Submit Payment Proof":
          setState(userId, "PAY_PROOF_INVOICE");
          await ctx.reply(
            `📤 *Submit Payment Proof*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):`,
            { parse_mode: "Markdown", ...CANCEL_KB },
          );
          return;

        case "🔍 Check Order Status":
          setState(userId, "ORDER_STATUS_INPUT");
          await ctx.reply(
            `🔍 *Check Order Status*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):`,
            { parse_mode: "Markdown", ...CANCEL_KB },
          );
          return;

        case "📄 Request Invoice Copy":
          setState(userId, "INVOICE_COPY_INPUT");
          await ctx.reply(
            `📄 *Request Invoice Copy*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):`,
            { parse_mode: "Markdown", ...CANCEL_KB },
          );
          return;

        case "👨‍💼 Speak to Staff":
          setState(userId, "SPEAK_ORDER_ID");
          await ctx.reply(
            `👨‍💼 *Speak to Staff*\n\nPlease enter your *Order ID / Invoice ID* so we can assist you faster.\n\nIf you don't have one, tap the button below.`,
            { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
          );
          return;

        case "🆕 New Customer / No Order ID":
          await handleNewCustomer(ctx, userId);
          return;

        default:
          await sendMenu(ctx);
          return;
      }
    }

    if (session.state === "STAFF_LOOKUP_ID") return handleStaffLookup(ctx, userId, text);
    if (session.state.startsWith("PAY_PROOF")) return handlePayProof(ctx, userId, text, session);
    if (session.state === "ORDER_STATUS_INPUT") return handleOrderStatus(ctx, userId, text);
    if (session.state === "INVOICE_COPY_INPUT") return handleInvoiceCopy(ctx, userId, text);
    if (session.state.startsWith("SPEAK_")) return handleSpeakToStaff(ctx, userId, text, session);
    if (session.state.startsWith("NEW_CUST_")) return handleNewCustomerFlow(ctx, userId, text, session);

    await sendMenu(ctx);
  });

  bot.launch({ allowedUpdates: ["message", "callback_query"] });

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
  logger.info("Etronin Home bot started");
}
