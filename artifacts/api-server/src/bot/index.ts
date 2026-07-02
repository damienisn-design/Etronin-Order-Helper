import { Telegraf, Markup, type Context } from "telegraf";
import { message } from "telegraf/filters";
import {
  appendEnquiry,
  appendRow,
  appendToOrderNotes,
  ensureSheetHeaders,
  generateId,
  getCustomerByTelegramId,
  getOrderByInvoiceNo,
  getOrdersByPhone,
  logInvoiceCopyRequest,
  logReminderSent,
  markEnquiryResolved,
  markTicketResolved,
  sgTimestamp,
  updateOrderPaid,
  updateOrderStatus,
  updatePaymentProof,
  upsertCustomerProfile,
  type OrderSummary,
} from "./sheets.js";
import { FAQ_ANSWERS, FAQ_TOPICS } from "./faq-data.js";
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

// ── Staff access control ───────────────────────────────────────────────────────
function isStaff(userId: number): boolean {
  const raw = process.env["STAFF_USER_IDS"] ?? "";
  if (!raw.trim()) return false;
  return raw.split(",").map((id) => id.trim()).includes(String(userId));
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
const MAIN_MENU = Markup.keyboard([
  ["📤 Submit Payment Proof", "🔍 Check Order Status"],
  ["📄 Request Invoice Copy", "🎟️ Climate Voucher Enquiry"],
  ["👨‍💼 Speak to Staff", "❓ FAQ / Common Questions"],
]).resize();

const CANCEL_KB = Markup.keyboard([["❌ Cancel"]]).resize();

const SKIP_CANCEL_KB = Markup.keyboard([["⏭️ No remarks", "❌ Cancel"]]).resize();

const NO_ORDER_ID_KB = Markup.keyboard([
  ["🔍 Search by Phone Number", "🆕 I don't have an Order ID"],
  ["❌ Cancel"],
]).resize();

const CONFIRM_DETAILS_KB = Markup.keyboard([
  ["✅ Yes, continue"],
  ["✏️ Update my details"],
  ["❌ Cancel"],
]).resize();

function choiceKB(options: string[]) {
  const rows: string[][] = [];
  for (let i = 0; i < options.length; i += 2) rows.push(options.slice(i, i + 2));
  rows.push(["❌ Cancel"]);
  return Markup.keyboard(rows).resize();
}

function faqKB(options: string[]) {
  const rows: string[][] = [];
  for (let i = 0; i < options.length; i += 2) rows.push(options.slice(i, i + 2));
  rows.push(["🔙 Back to Main Menu"]);
  return Markup.keyboard(rows).resize();
}

// ── Helpers ────────────────────────────────────────────────────────────────────
async function sendMenu(ctx: Context) {
  await ctx.reply("How can I help you today? Please choose an option below. 👇", MAIN_MENU);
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

function formatOrderCard(order: OrderSummary, title = "📋 *Order Details*"): string {
  let msg = `${title}\n\n`;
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

function orderPickKB(orders: OrderSummary[]): ReturnType<typeof Markup.keyboard> {
  const rows = orders.map((o) => {
    const label = `${safe(o.invoiceNo)} — ${safe(o.products, "Order").slice(0, 25)} (${safe(o.orderStatus, safe(o.paymentStatus, "—"))})`;
    return [label];
  });
  rows.push(["❌ Cancel"]);
  return Markup.keyboard(rows).resize();
}

async function tryGetSavedDetails(userId: number): Promise<{ name: string; phone: string } | null> {
  try { return await getCustomerByTelegramId(String(userId)); } catch { return null; }
}

// Send a "Manual Check Required" notification to the staff group.
// Returns the generated Ticket ID.
async function sendManualCheckToStaff(
  ctx: Context,
  userId: number,
  type: string,
  name: string,
  phone: string,
  staffMessage: string,
): Promise<string> {
  const ts = sgTimestamp();
  const ticketId = generateId("TKT");
  const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;

  await appendRow("Staff Support", [
    ticketId, ts, name, phone, type, staffMessage, "", "Issue Raised",
  ]);

  const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
  if (staffGroupId) {
    const msg =
      `📩 *Customer Service Request*\n\n` +
      `Type: ${type}\n` +
      `Identifier: No Order ID Provided\n` +
      `👤 Name: ${name}\n` +
      `📱 Phone: ${phone}\n` +
      `💬 Telegram: ${telegramUser}\n` +
      `🗓 Time: ${ts}\n\n` +
      `*Message:*\n${staffMessage}\n\n` +
      `⚠️ *Action Required:*\nStaff to manually check and follow up with customer.`;
    await ctx.telegram.sendMessage(staffGroupId, msg, {
      parse_mode: "Markdown",
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback("✅ Mark Resolved", `resolve_tkt:${ticketId}`)],
      ]).reply_markup,
    });
  }
  return ticketId;
}

// ── Staff order lookup ─────────────────────────────────────────────────────────
async function handleStaffLookup(ctx: Context, userId: number, text: string) {
  const invNo = text.trim().toUpperCase();
  let order: OrderSummary | null = null;
  try { order = await getOrderByInvoiceNo(invNo); } catch {}
  resetSession(userId);

  if (!order) {
    await ctx.reply(
      `❌ *Order not found*\n\nNo order with ID \`${invNo}\` exists. Check the ID and try \`/staff\` again.`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
    return;
  }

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

  const awaitingPayment = (order.paymentStatus ?? "").toLowerCase().includes("awaiting");
  const hasTelegramId = !!(order.telegramChatId ?? "").trim();
  if (awaitingPayment && hasTelegramId) {
    const alreadySent = (order.notes ?? "").includes("Reminder sent");
    await ctx.reply(
      `💡 This order is *awaiting payment* and the customer has Telegram linked.${alreadySent ? "\n_(A reminder was previously sent — see Notes above)_" : ""}`,
      {
        parse_mode: "Markdown",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback(
            alreadySent ? "⏰ Send Another Payment Reminder" : "⏰ Send Payment Reminder",
            `remind:${order.invoiceNo}`,
          )],
        ]).reply_markup,
      },
    );
  }
}

// ── CHECK ORDER STATUS ─────────────────────────────────────────────────────────
// Primary: Order ID → show order card (with payment reminder hint if awaiting)
// Fallback: "I don't have an Order ID" → collect name + phone → send to staff
async function handleOrderStatus(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "ORDER_STATUS_INPUT": {
      if (text === "🔍 Search by Phone Number") {
        setState(userId, "ORDER_STATUS_PHONE");
        await ctx.reply(`📱 Enter your *Singapore phone number* to search for your orders:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
        return;
      }
      if (text === "🆕 I don't have an Order ID") {
        setState(userId, "ORDER_STATUS_NO_ORDER_NAME");
        await ctx.reply(
          `Please enter your *full name* so we can ask staff to locate your order:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      resetSession(userId);
      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nTap *🔍 Check Order Status* again and choose *Search by Phone Number* to search by phone, or tap *👨‍💼 Speak to Staff* for help.`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
        return;
      }
      let msg = formatOrderCard(order);
      if ((order.paymentStatus ?? "").toLowerCase().includes("awaiting")) {
        msg += `\n⚠️ *Action Required:* Your order is awaiting payment. Please transfer the amount and tap *📤 Submit Payment Proof* to upload your screenshot.`;
      }
      await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
      break;
    }

    case "ORDER_STATUS_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore phone number (e.g. 91234567).", CANCEL_KB);
        return;
      }
      let orders: OrderSummary[] = [];
      try { orders = await getOrdersByPhone(text); } catch {}

      if (orders.length === 0) {
        // Phone not found → collect name for manual check
        setState(userId, "ORDER_STATUS_NO_ORDER_NAME", { noOrderPhone: text });
        await ctx.reply(
          `❌ No orders found for *${text}*.\n\nPlease enter your *full name* so we can ask staff to locate your order manually:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      if (orders.length === 1) {
        resetSession(userId);
        let msg = formatOrderCard(orders[0]!);
        if ((orders[0]!.paymentStatus ?? "").toLowerCase().includes("awaiting")) {
          msg += `\n⚠️ *Action Required:* Your order is awaiting payment. Please tap *📤 Submit Payment Proof* after transferring.`;
        }
        await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
        return;
      }
      setState(userId, "ORDER_STATUS_PICK", { pickOrders: JSON.stringify(orders.map((o) => o.invoiceNo)) });
      let pickMsg = `📋 *${orders.length} orders found* for that phone number. Which one would you like to check?\n\n`;
      orders.forEach((o, i) => {
        pickMsg += `${i + 1}. \`${safe(o.invoiceNo)}\` — ${safe(o.products, "Order").slice(0, 30)} *(${safe(o.orderStatus, safe(o.paymentStatus, "—"))})*\n`;
      });
      await ctx.reply(pickMsg, { parse_mode: "Markdown", ...orderPickKB(orders) });
      break;
    }

    case "ORDER_STATUS_PICK": {
      const ids: string[] = JSON.parse(session.data["pickOrders"] ?? "[]");
      const invNo = text.split(" — ")[0]?.trim() ?? text.trim().toUpperCase();
      const matchId = ids.find((id) => invNo.toUpperCase().includes(id.toUpperCase()));
      if (!matchId) {
        await ctx.reply("Please tap one of the order options below.", orderPickKB(ids.map((id) => ({ invoiceNo: id } as OrderSummary))));
        return;
      }
      let found: OrderSummary | null = null;
      try { found = await getOrderByInvoiceNo(matchId); } catch {}
      resetSession(userId);
      if (found) {
        await ctx.reply(formatOrderCard(found), { parse_mode: "Markdown", ...MAIN_MENU });
      } else {
        await ctx.reply("❌ Could not load that order. Please try again.", MAIN_MENU);
      }
      break;
    }

    case "ORDER_STATUS_NO_ORDER_NAME": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "ORDER_STATUS_NO_ORDER_PHONE", { noOrderName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "ORDER_STATUS_NO_ORDER_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).", CANCEL_KB);
        return;
      }
      const name = session.data["noOrderName"] ?? "Not provided";
      const phone = text.trim();
      try {
        await upsertCustomerProfile(String(userId), name, phone, sgTimestamp());
        const ticketId = await sendManualCheckToStaff(
          ctx, userId,
          "Check Order Status",
          name, phone,
          "Customer requested manual order status check.",
        );
        resetSession(userId);
        await ctx.reply(
          `✅ *Request submitted!*\n\n🎫 Ticket: \`${ticketId}\`\n\nOur staff will check your order and follow up with you at *${phone}* shortly. Thank you!`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
      } catch (err) {
        logger.error({ err }, "Failed to submit manual order status check");
        await ctx.reply("❌ Something went wrong. Please try again or tap 👨‍💼 Speak to Staff.", MAIN_MENU);
        resetSession(userId);
      }
      break;
    }
  }
}

// ── REQUEST INVOICE COPY ───────────────────────────────────────────────────────
// Primary: Order ID → log + notify staff to resend
// Fallback: No Order ID → collect name + phone → send to staff
async function handleInvoiceCopy(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "INVOICE_COPY_INPUT": {
      if (text === "🔍 Search by Phone Number") {
        setState(userId, "INVOICE_COPY_PHONE");
        await ctx.reply(`📱 Enter your *Singapore phone number* to find your order:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
        return;
      }
      if (text === "🆕 I don't have an Order ID") {
        setState(userId, "INVOICE_COPY_NO_ORDER_NAME");
        await ctx.reply(`Please enter your *full name* so we can locate your invoice:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
        return;
      }
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease check and try again, or tap *I don't have an Order ID* if you are unsure of your Order ID.`,
          { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
        );
        return;
      }
      await processInvoiceCopyFound(ctx, userId, order);
      break;
    }

    case "INVOICE_COPY_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore phone number (e.g. 91234567).", CANCEL_KB);
        return;
      }
      let orders: OrderSummary[] = [];
      try { orders = await getOrdersByPhone(text); } catch {}
      if (orders.length === 0) {
        setState(userId, "INVOICE_COPY_NO_ORDER_NAME", { noOrderPhone: text });
        await ctx.reply(
          `❌ No orders found for *${text}*.\n\nPlease enter your *full name* and we will have staff locate your invoice manually:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      if (orders.length === 1) {
        await processInvoiceCopyFound(ctx, userId, orders[0]!);
        return;
      }
      setState(userId, "INVOICE_COPY_PICK", { pickOrders: JSON.stringify(orders.map((o) => o.invoiceNo)) });
      let pickMsg = `📋 *${orders.length} orders found*. Which invoice do you need?\n\n`;
      orders.forEach((o, i) => {
        pickMsg += `${i + 1}. \`${safe(o.invoiceNo)}\` — ${safe(o.products, "Order").slice(0, 30)} *(${safe(o.paymentStatus, "—")})*\n`;
      });
      await ctx.reply(pickMsg, { parse_mode: "Markdown", ...orderPickKB(orders) });
      break;
    }

    case "INVOICE_COPY_PICK": {
      const ids: string[] = JSON.parse(session.data["pickOrders"] ?? "[]");
      const invNo = text.split(" — ")[0]?.trim() ?? text.trim().toUpperCase();
      const matchId = ids.find((id) => invNo.toUpperCase().includes(id.toUpperCase()));
      if (!matchId) {
        await ctx.reply("Please tap one of the order options below.", CANCEL_KB);
        return;
      }
      let found: OrderSummary | null = null;
      try { found = await getOrderByInvoiceNo(matchId); } catch {}
      if (found) {
        await processInvoiceCopyFound(ctx, userId, found);
      } else {
        await ctx.reply("❌ Could not load that order. Please try again.", CANCEL_KB);
      }
      break;
    }

    case "INVOICE_COPY_NO_ORDER_NAME": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "INVOICE_COPY_NO_ORDER_PHONE", { noOrderName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "INVOICE_COPY_NO_ORDER_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).", CANCEL_KB);
        return;
      }
      const name = session.data["noOrderName"] ?? "Not provided";
      const phone = text.trim();
      try {
        await upsertCustomerProfile(String(userId), name, phone, sgTimestamp());
        const ticketId = await sendManualCheckToStaff(
          ctx, userId,
          "Request Invoice Copy",
          name, phone,
          "Customer requested invoice copy. No Order ID provided.",
        );
        resetSession(userId);
        await ctx.reply(
          `✅ *Request submitted!*\n\n🎫 Ticket: \`${ticketId}\`\n\nOur staff will locate and resend your invoice to *${phone}* shortly. Thank you!`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
      } catch (err) {
        logger.error({ err }, "Failed to submit manual invoice copy request");
        await ctx.reply("❌ Something went wrong. Please try again or tap 👨‍💼 Speak to Staff.", MAIN_MENU);
        resetSession(userId);
      }
      break;
    }
  }
}

async function processInvoiceCopyFound(ctx: Context, userId: number, order: OrderSummary) {
  const ts = sgTimestamp();
  try { await logInvoiceCopyRequest(order.invoiceNo, ts); } catch {}
  const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
  if (staffGroupId) {
    try {
      await ctx.telegram.sendMessage(
        staffGroupId,
        `📄 *Invoice Copy Requested*\n\nOrder ID: ${order.invoiceNo}\nCustomer: ${safe(order.customerName)}\nPhone: ${safe(order.phone)}\nTime: ${ts}\n\nPlease resend the invoice to the customer.`,
        { parse_mode: "Markdown" },
      );
    } catch {}
  }
  resetSession(userId);
  let msg = `📄 *Invoice Copy Request Received*\n\n`;
  msg += formatOrderCard(order);
  msg += `\n\nYour request has been logged. Our staff will resend your invoice shortly.\nFor urgent requests, tap *👨‍💼 Speak to Staff*.`;
  await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
}

// ── SUBMIT PAYMENT PROOF ───────────────────────────────────────────────────────
// Primary: Order ID → show order summary → upload screenshot → send to staff
// Fallback: No Order ID → collect name + phone → upload screenshot + optional remarks → send to staff
async function handlePayProof(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "PAY_PROOF_INVOICE": {
      if (text === "🔍 Search by Phone Number") {
        setState(userId, "PAY_PROOF_INVOICE_PHONE");
        await ctx.reply(`📱 Enter your *Singapore phone number* to find your order:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
        return;
      }
      if (text === "🆕 I don't have an Order ID") {
        setState(userId, "PAY_PROOF_NO_ORDER_NAME");
        await ctx.reply(
          `No problem! Please enter your *full name* so we can match your payment manually:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease double-check and try again, or search by phone number.`,
          { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
        );
        return;
      }
      await showProofOrderConfirm(ctx, userId, order);
      break;
    }

    case "PAY_PROOF_INVOICE_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore phone number (e.g. 91234567).", CANCEL_KB);
        return;
      }
      let orders: OrderSummary[] = [];
      try { orders = await getOrdersByPhone(text); } catch {}
      if (orders.length === 0) {
        setState(userId, "PAY_PROOF_NO_ORDER_NAME", { noOrderPhone: text });
        await ctx.reply(
          `❌ No orders found for *${text}*.\n\nPlease enter your *full name* and we'll match your payment manually:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      if (orders.length === 1) {
        await showProofOrderConfirm(ctx, userId, orders[0]!);
        return;
      }
      setState(userId, "PAY_PROOF_INVOICE_PICK", { pickOrders: JSON.stringify(orders.map((o) => o.invoiceNo)) });
      let pickMsg = `📋 *${orders.length} orders found*. Which one are you paying for?\n\n`;
      orders.forEach((o, i) => {
        pickMsg += `${i + 1}. \`${safe(o.invoiceNo)}\` — ${safe(o.products, "Order").slice(0, 30)} *(${safe(o.paymentStatus, "—")})*\n`;
      });
      await ctx.reply(pickMsg, { parse_mode: "Markdown", ...orderPickKB(orders) });
      break;
    }

    case "PAY_PROOF_INVOICE_PICK": {
      const ids: string[] = JSON.parse(session.data["pickOrders"] ?? "[]");
      const invNo = text.split(" — ")[0]?.trim() ?? text.trim().toUpperCase();
      const matchId = ids.find((id) => invNo.toUpperCase().includes(id.toUpperCase()));
      if (!matchId) {
        await ctx.reply("Please tap one of the order options below.", CANCEL_KB);
        return;
      }
      let found: OrderSummary | null = null;
      try { found = await getOrderByInvoiceNo(matchId); } catch {}
      if (found) {
        await showProofOrderConfirm(ctx, userId, found);
      } else {
        await ctx.reply("❌ Could not load that order. Please try again.", CANCEL_KB);
      }
      break;
    }

    case "PAY_PROOF_PHOTO": {
      await ctx.reply("📷 Please *upload a screenshot or photo* of your payment proof.", {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    // ── Fallback flow (no Order ID) ────────────────────────────────────────────
    case "PAY_PROOF_NO_ORDER_NAME": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "PAY_PROOF_NO_ORDER_PHONE", { noOrderName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "PAY_PROOF_NO_ORDER_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).", CANCEL_KB);
        return;
      }
      const phone = text.trim();
      const name = session.data["noOrderName"] ?? "";
      try { await upsertCustomerProfile(String(userId), name, phone, sgTimestamp()); } catch {}
      setState(userId, "PAY_PROOF_NO_ORDER_PHOTO", { noOrderPhone: phone });
      await ctx.reply(
        `✅ Details saved.\n\nNow please upload your *PayNow / Bank Transfer screenshot*: 📸`,
        { parse_mode: "Markdown", ...CANCEL_KB },
      );
      break;
    }

    case "PAY_PROOF_NO_ORDER_PHOTO": {
      await ctx.reply("📷 Please *upload a screenshot or photo* of your payment proof.", {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "PAY_PROOF_NO_ORDER_REMARKS": {
      const remarks = (text === "⏭️ No remarks") ? "" : text;
      await submitManualPaymentProof(ctx, userId, session, remarks);
      break;
    }
  }
}

async function showProofOrderConfirm(ctx: Context, userId: number, order: OrderSummary) {
  setState(userId, "PAY_PROOF_PHOTO", { proofInvoiceNo: order.invoiceNo });
  let summary = `📋 *Order Found*\n\n`;
  summary += `🔖 *Order ID:* \`${safe(order.invoiceNo)}\`\n`;
  summary += `👤 *Name:* ${safe(order.customerName)}\n`;
  summary += `📱 *Phone:* ${safe(order.phone)}\n`;
  if (order.products) summary += `🛒 *Products:* ${safe(order.products)}\n`;
  summary += `💰 *Total Amount:* ${money(order.totalAmount)}\n`;
  summary += `📌 *Payment Status:* ${safe(order.paymentStatus)}\n\n`;
  summary += `Please upload your *PayNow / Bank Transfer payment screenshot* now. 📸`;
  await ctx.reply(summary, { parse_mode: "Markdown", ...CANCEL_KB });
}

async function submitPaymentProof(ctx: Context, userId: number, session: Session, fileId: string) {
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
        `*Action Required:* Verify screenshot against PayNow / bank record. Tap button below if correct.`;
      await ctx.telegram.sendPhoto(staffGroupId, fileId, {
        caption,
        parse_mode: "Markdown",
        reply_markup: Markup.inlineKeyboard([
          [
            Markup.button.callback("✅ Mark as Paid", `paid:${invoiceNo}`),
            Markup.button.callback("❌ Reject Proof", `reject_proof:${invoiceNo}`),
          ],
          [
            Markup.button.callback("📝 Add Remark", `add_remark:${invoiceNo}`),
            Markup.button.callback("📞 Follow Up Required", `follow_up:${invoiceNo}`),
          ],
        ]).reply_markup,
      });
    }
    resetSession(userId);
    await ctx.reply(
      `✅ *Payment proof submitted!*\n\n🔖 *Order ID:* \`${invoiceNo}\`\n📌 *Status:* Payment Proof Submitted - Awaiting Verification\n\nOur staff will verify and update your order status. Thank you! 🙏`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to submit payment proof");
    await ctx.reply("❌ Something went wrong. Please try again or contact us.", MAIN_MENU);
    resetSession(userId);
  }
}

async function submitManualPaymentProof(
  ctx: Context,
  userId: number,
  session: Session,
  remarks: string,
) {
  const name = session.data["noOrderName"] ?? "Not provided";
  const phone = session.data["noOrderPhone"] ?? "Not provided";
  const photoId = session.data["noOrderPhotoId"] ?? "";
  const ts = sgTimestamp();
  const ticketId = generateId("TKT");
  const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;

  try {
    await appendRow("Staff Support", [
      ticketId, ts, name, phone, "Payment Proof (No Order ID)",
      remarks || "No remarks", photoId, "Issue Raised",
    ]);

    const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
    if (staffGroupId) {
      const caption =
        `📩 *Payment Proof Submission (No Order ID)*\n\n` +
        `🎫 Ticket: ${ticketId}\n` +
        `👤 Name: ${name}\n` +
        `📱 Phone: ${phone}\n` +
        `💬 Telegram: ${telegramUser}\n` +
        `🗓 Time: ${ts}\n` +
        (remarks ? `📝 Remarks: ${remarks}\n` : "") +
        `\n⚠️ *Manual Check Required:* No Order ID. Please verify payment manually.`;
      await ctx.telegram.sendPhoto(staffGroupId, photoId, {
        caption,
        parse_mode: "Markdown",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback("✅ Mark Resolved", `resolve_tkt:${ticketId}`)],
        ]).reply_markup,
      });
    }

    resetSession(userId);
    await ctx.reply(
      `✅ *Payment proof submitted!*\n\n🎫 Ticket: \`${ticketId}\`\n\nOur staff will verify your payment manually and follow up at *${phone}*. Thank you! 🙏`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to submit manual payment proof");
    await ctx.reply("❌ Something went wrong. Please try again or tap 👨‍💼 Speak to Staff.", MAIN_MENU);
    resetSession(userId);
  }
}

// ── CLIMATE VOUCHER ENQUIRY ────────────────────────────────────────────────────
// Flow: product link/screenshot → name/phone (or reuse saved) → optional remarks → submit
// No voucher code/intent asked — voucher is scanned at delivery
async function handleVoucher(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "VOUCHER_PRODUCT": {
      setState(userId, "VOUCHER_PRODUCT", { voucherProduct: text.trim() });
      await goToVoucherDetails(ctx, userId, session);
      break;
    }

    case "VOUCHER_CONFIRM_DETAILS": {
      if (text === "✅ Yes, continue") {
        setState(userId, "VOUCHER_REMARKS", {
          voucherName: session.data["savedName"] ?? "",
          voucherPhone: session.data["savedPhone"] ?? "",
        });
        await ctx.reply(
          `📝 Any *remarks or additional details* for our staff? (e.g. delivery area, preferred timing, questions)`,
          { parse_mode: "Markdown", ...SKIP_CANCEL_KB },
        );
      } else if (text === "✏️ Update my details") {
        setState(userId, "VOUCHER_NAME");
        await ctx.reply(`👤 Please enter your *full name*:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
      } else {
        await ctx.reply("Please choose an option below:", CONFIRM_DETAILS_KB);
      }
      break;
    }

    case "VOUCHER_NAME": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "VOUCHER_PHONE", { voucherName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "VOUCHER_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).", CANCEL_KB);
        return;
      }
      const voucherPhone = text.trim();
      const voucherName = session.data["voucherName"] ?? "";
      try { await upsertCustomerProfile(String(userId), voucherName, voucherPhone, sgTimestamp()); } catch {}
      setState(userId, "VOUCHER_REMARKS", { voucherPhone });
      await ctx.reply(
        `📝 Any *remarks or additional details*? (e.g. delivery area, preferred timing, questions)`,
        { parse_mode: "Markdown", ...SKIP_CANCEL_KB },
      );
      break;
    }

    case "VOUCHER_REMARKS": {
      await submitVoucherEnquiry(ctx, userId, session, text === "⏭️ No remarks" ? "" : text);
      break;
    }
  }
}

async function goToVoucherDetails(ctx: Context, userId: number, session: Session) {
  const saved = await tryGetSavedDetails(userId);
  if (saved) {
    setState(userId, "VOUCHER_CONFIRM_DETAILS", {
      savedName: saved.name,
      savedPhone: saved.phone,
    });
    await ctx.reply(
      `We found your previous details:\n\n👤 *Name:* ${saved.name}\n📱 *Phone:* ${saved.phone}\n\nAre these still correct?`,
      { parse_mode: "Markdown", ...CONFIRM_DETAILS_KB },
    );
  } else {
    setState(userId, "VOUCHER_NAME");
    await ctx.reply(`👤 Please enter your *full name*:`, {
      parse_mode: "Markdown", ...CANCEL_KB,
    });
  }
}

async function submitVoucherEnquiry(
  ctx: Context,
  userId: number,
  session: Session,
  remarks: string,
) {
  const d = session.data;
  const ts = sgTimestamp();
  const enquiryId = generateId("ENQ");
  const name = d["voucherName"] ?? "Not provided";
  const phone = d["voucherPhone"] ?? "Not provided";
  const product = d["voucherProduct"] ?? "Not specified";
  const photoId = d["voucherPhotoId"] ?? "";
  const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;
  const productDisplay = photoId ? "[Product screenshot attached]" : product;

  try {
    await appendEnquiry({
      enquiryId,
      dateCreated: ts,
      name,
      phone,
      telegramUsername: telegramUser,
      enquiryType: "Climate Voucher Enquiry",
      productLink: productDisplay,
      voucherIntent: "Climate Voucher (scanned at delivery)",
      message: remarks || "No additional remarks",
    });

    const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
    if (staffGroupId) {
      const staffMsg =
        `🟢 *New Climate Voucher Enquiry*\n\n` +
        `🎫 Enquiry ID: ${enquiryId}\n` +
        `👤 Customer: ${name}\n` +
        `📱 Phone: ${phone}\n` +
        `💬 Telegram: ${telegramUser}\n` +
        `🗓 Time: ${ts}\n\n` +
        `*Product:*\n${productDisplay}\n\n` +
        (remarks ? `*Remarks:*\n${remarks}\n\n` : "") +
        `*Action Required:*\nVerify stock, Climate Voucher eligibility, final price, and contact customer.`;

      const resolveBtn = Markup.inlineKeyboard([
        [Markup.button.callback("✅ Mark Resolved", `resolve_enq:${enquiryId}`)],
      ]).reply_markup;

      if (photoId) {
        await ctx.telegram.sendPhoto(staffGroupId, photoId, {
          caption: staffMsg,
          parse_mode: "Markdown",
          reply_markup: resolveBtn,
        });
      } else {
        await ctx.telegram.sendMessage(staffGroupId, staffMsg, {
          parse_mode: "Markdown",
          reply_markup: resolveBtn,
        });
      }
    }

    resetSession(userId);
    await ctx.reply(
      `✅ *Voucher Enquiry Submitted!*\n\n🎫 *Enquiry ID:* \`${enquiryId}\`\n\nOur staff will verify the product eligibility and contact you at *${phone}* shortly. Thank you! 🙏`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to submit voucher enquiry");
    await ctx.reply("❌ Something went wrong. Please try again or tap 👨‍💼 Speak to Staff.", MAIN_MENU);
    resetSession(userId);
  }
}

// ── FAQ ────────────────────────────────────────────────────────────────────────
async function handleFaq(ctx: Context, userId: number, text: string) {
  if (FAQ_TOPICS.includes(text)) {
    const answer = FAQ_ANSWERS[text];
    if (answer) {
      // Send the answer, then immediately re-show the FAQ menu
      await ctx.reply(answer, { parse_mode: "Markdown" });
      setState(userId, "FAQ_MENU");
      await ctx.reply(
        `Anything else you would like to know? 👇`,
        { ...faqKB(FAQ_TOPICS) },
      );
      return;
    }
  }
  // Unknown input — re-show FAQ menu
  setState(userId, "FAQ_MENU");
  await ctx.reply(`❓ *FAQ / Common Questions*\n\nWhat would you like to know?`, {
    parse_mode: "Markdown", ...faqKB(FAQ_TOPICS),
  });
}

// ── SPEAK TO STAFF ─────────────────────────────────────────────────────────────
// Primary: Order ID found → category → message (name/phone pulled from order record)
// Fallback: No Order ID → check saved details → name + phone → category → message
async function handleSpeakToStaff(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "SPEAK_ORDER_ID": {
      if (text === "🆕 I don't have an Order ID") {
        const saved = await tryGetSavedDetails(userId);
        if (saved) {
          setState(userId, "SPEAK_CONFIRM_DETAILS", {
            speakOrderId: "", savedName: saved.name, savedPhone: saved.phone,
          });
          await ctx.reply(
            `We found your previous details:\n\n👤 *Name:* ${saved.name}\n📱 *Phone:* ${saved.phone}\n\nAre these still correct?`,
            { parse_mode: "Markdown", ...CONFIRM_DETAILS_KB },
          );
        } else {
          setState(userId, "SPEAK_NAME_NO_ORDER", { speakOrderId: "" });
          await ctx.reply(`Please enter your *full name*:`, {
            parse_mode: "Markdown", ...CANCEL_KB,
          });
        }
        return;
      }
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease double-check your Order ID, or tap *I don't have an Order ID* to continue without one.`,
          { parse_mode: "Markdown", ...Markup.keyboard([["🆕 I don't have an Order ID"], ["❌ Cancel"]]).resize() },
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

    case "SPEAK_CONFIRM_DETAILS": {
      if (text === "✅ Yes, continue") {
        setState(userId, "SPEAK_CATEGORY", {
          speakName: session.data["savedName"] ?? "",
          speakPhone: session.data["savedPhone"] ?? "",
        });
        await ctx.reply(`What is your issue about?`, choiceKB(SPEAK_CATEGORIES));
      } else if (text === "✏️ Update my details") {
        setState(userId, "SPEAK_NAME_NO_ORDER", { speakOrderId: "" });
        await ctx.reply(`Please enter your *full name*:`, {
          parse_mode: "Markdown", ...CANCEL_KB,
        });
      } else {
        await ctx.reply("Please choose an option below:", CONFIRM_DETAILS_KB);
      }
      break;
    }

    case "SPEAK_NAME_NO_ORDER": {
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "SPEAK_PHONE_NO_ORDER", { speakName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
      break;
    }

    case "SPEAK_PHONE_NO_ORDER": {
      if (!isValidSGPhone(text)) {
        await ctx.reply("❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).", CANCEL_KB);
        return;
      }
      const speakPhone = text.trim();
      const speakName = session.data["speakName"] ?? "";
      try { await upsertCustomerProfile(String(userId), speakName, speakPhone, sgTimestamp()); } catch {}
      setState(userId, "SPEAK_CATEGORY", { speakPhone });
      await ctx.reply(`What is your issue about?`, choiceKB(SPEAK_CATEGORIES));
      break;
    }

    case "SPEAK_CATEGORY": {
      if (!SPEAK_CATEGORIES.includes(text)) {
        await ctx.reply("Please select a category:", choiceKB(SPEAK_CATEGORIES));
        return;
      }
      setState(userId, "SPEAK_MESSAGE", { speakCategory: text });
      await ctx.reply(`Please *type your message* and we will get back to you as soon as possible:`, {
        parse_mode: "Markdown", ...CANCEL_KB,
      });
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

      try {
        await appendRow("Staff Support", [
          ticketId, ts, name, phone, category,
          orderId ? `[${orderId}] ${text}` : text,
          "", "Issue Raised",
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
          await ctx.telegram.sendMessage(staffGroupId, staffMsg, {
            parse_mode: "Markdown",
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback("✅ Mark Resolved", `resolve_tkt:${ticketId}`)],
            ]).reply_markup,
          });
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

// ── ORDER STATUS UPDATE (staff) ────────────────────────────────────────────────
const ORDER_STATUS_OPTIONS = [
  "Pending Payment",
  "Awaiting Verification",
  "Processing",
  "Ready for Delivery",
  "Delivered",
  "Issue Pending",
];

// Customer-facing message for each status change (only statuses that warrant notification)
function statusNotifyMsg(invoiceNo: string, status: string): string | null {
  switch (status) {
    case "Processing":
      return (
        `📦 *Order Update — Etronin Home*\n\n` +
        `Your order *\`${invoiceNo}\`* is now being *processed*.\n\n` +
        `We will contact you soon to arrange delivery. Thank you for your patience! 🙏`
      );
    case "Ready for Delivery":
      return (
        `🚚 *Ready for Delivery — Etronin Home*\n\n` +
        `Great news! Your order *\`${invoiceNo}\`* is *ready for delivery*.\n\n` +
        `Our team will contact you shortly to schedule your delivery slot. Thank you! 🙏`
      );
    case "Delivered":
      return (
        `✅ *Delivered — Etronin Home*\n\n` +
        `Your order *\`${invoiceNo}\`* has been successfully *delivered*.\n\n` +
        `Thank you for choosing Etronin Home! If you have any questions or issues, tap *👨‍💼 Speak to Staff*. 🙏`
      );
    case "Issue Pending":
      return (
        `⚠️ *Order Update — Etronin Home*\n\n` +
        `Our team is looking into an issue with your order *\`${invoiceNo}\`*.\n\n` +
        `We will follow up with you shortly. Tap *👨‍💼 Speak to Staff* if you need immediate assistance.`
      );
    default:
      return null;
  }
}

async function handleStaffStatus(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "STAFF_STATUS_INPUT": {
      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      if (!order) {
        await ctx.reply(
          `❌ Order *${invNo}* not found. Please check the Order ID and try again:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      setState(userId, "STAFF_STATUS_PICK", { statusInvoiceNo: invNo });
      const card =
        `📦 *Update Order Status*\n\n` +
        `🔖 Order: \`${invNo}\`\n` +
        `👤 Customer: ${safe(order.customerName)}\n` +
        `📱 Phone: ${safe(order.phone)}\n` +
        `📌 Payment Status: ${safe(order.paymentStatus, "Not set")}\n` +
        `📦 Order Status: ${safe(order.orderStatus, "Not set")}\n\n` +
        `Select the new status:`;
      await ctx.reply(card, { parse_mode: "Markdown", ...choiceKB(ORDER_STATUS_OPTIONS) });
      break;
    }

    case "STAFF_STATUS_PICK": {
      if (!ORDER_STATUS_OPTIONS.includes(text)) {
        await ctx.reply("Please select one of the status options below:", choiceKB(ORDER_STATUS_OPTIONS));
        return;
      }
      const invoiceNo = session.data["statusInvoiceNo"] ?? "";
      const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(userId);
      const ts = sgTimestamp();

      // Payment-related statuses → update paymentStatus col; fulfilment → orderStatus col
      const isPaymentStatus = ["Pending Payment", "Awaiting Verification"].includes(text);
      const result = await updateOrderStatus(
        invoiceNo,
        isPaymentStatus ? null : text,
        isPaymentStatus ? text : null,
        staffId,
        ts,
      );

      resetSession(userId);

      if (!result.found) {
        await ctx.reply(`❌ Order *${invoiceNo}* not found — nothing was changed.`, { parse_mode: "Markdown", ...MAIN_MENU });
        return;
      }

      // Notify the customer if possible
      const notify = statusNotifyMsg(invoiceNo, text);
      if (notify && result.telegramChatId) {
        try { await ctx.telegram.sendMessage(result.telegramChatId, notify, { parse_mode: "Markdown" }); } catch {}
      }

      const notified = notify && result.telegramChatId ? " _(customer notified)_" : "";
      await ctx.reply(
        `✅ *Order status updated*\n\n🔖 Order: \`${invoiceNo}\`\n📌 New Status: ${text}\n🗓 Updated by ${staffId} at ${ts}${notified}`,
        { parse_mode: "Markdown", ...MAIN_MENU },
      );
      break;
    }
  }
}

// ── ADD REMARK state (staff types a remark after tapping 📝 Add Remark) ────────
async function handleStaffRemark(ctx: Context, userId: number, text: string, session: Session) {
  if (session.state !== "STAFF_REMARK_INPUT") return;
  const invoiceNo = session.data["remarkInvoiceNo"] ?? "";
  const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(userId);
  const ts = sgTimestamp();
  const note = `Remark by ${staffId} on ${ts}: ${text}`;
  try {
    await appendToOrderNotes(invoiceNo, note);
    resetSession(userId);
    await ctx.reply(
      `📝 *Remark saved*\n\n🔖 Order: \`${invoiceNo}\`\n💬 Remark: ${text}`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to save remark");
    await ctx.reply("❌ Could not save remark. Please try again.", MAIN_MENU);
    resetSession(userId);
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

  // ── /start ────────────────────────────────────────────────────────────────
  bot.start(async (ctx) => {
    resetSession(ctx.from.id);
    await ctx.reply(
      `👋 Welcome to *Etronin Home*! We're here to help with your orders.\n\nPlease choose an option below:`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  });

  // ── /staff ────────────────────────────────────────────────────────────────
  bot.command("staff", async (ctx) => {
    const userId = ctx.from.id;
    if (!isStaff(userId)) {
      await ctx.reply("⛔ You are not authorised to use this command.");
      return;
    }
    resetSession(userId);
    setState(userId, "STAFF_LOOKUP_ID");
    await ctx.reply(`🔍 *Staff Order Lookup*\n\nEnter the *Order ID / Invoice ID* to look up:`, {
      parse_mode: "Markdown", ...CANCEL_KB,
    });
  });

  // ── Photo handler ─────────────────────────────────────────────────────────
  bot.on(message("photo"), async (ctx) => {
    const userId = ctx.from.id;
    const session = getSession(userId);
    const photo = ctx.message.photo[ctx.message.photo.length - 1]!;
    const fileId = photo.file_id;

    if (session.state === "PAY_PROOF_PHOTO") {
      await submitPaymentProof(ctx, userId, session, fileId);

    } else if (session.state === "PAY_PROOF_NO_ORDER_PHOTO") {
      // Manual payment proof — store photo and ask for optional remarks
      setState(userId, "PAY_PROOF_NO_ORDER_REMARKS", { noOrderPhotoId: fileId });
      await ctx.reply(
        `📷 Screenshot received!\n\nAny *remarks or additional details*? (e.g. payment reference, bank name, transfer time)`,
        { parse_mode: "Markdown", ...SKIP_CANCEL_KB },
      );

    } else if (session.state === "VOUCHER_PRODUCT") {
      // Product screenshot uploaded instead of a link
      setState(userId, "VOUCHER_PRODUCT", { voucherProduct: "[Product screenshot]", voucherPhotoId: fileId });
      await ctx.reply(`📷 Product screenshot received! Let's get your contact details.`);
      await goToVoucherDetails(ctx, userId, getSession(userId));

    } else {
      await ctx.reply("📷 Photo received. Please use the menu to start a request.", MAIN_MENU);
    }
  });

  // ── Inline button: ✅ Mark as Paid ────────────────────────────────────────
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
      } catch { /* Non-fatal */ }
      await ctx.answerCbQuery(`✅ ${invoiceNo} marked as Paid!`);
      if (customerChatId) {
        try {
          await ctx.telegram.sendMessage(
            customerChatId,
            `✅ *Payment Confirmed!*\n\nYour payment for order *${invoiceNo}* has been verified.\n\n📦 Your order status is now *Processing*.\nOur team will contact you shortly to arrange delivery. Thank you! 🙏`,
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

  // ── Inline button: ⏰ Send Payment Reminder ───────────────────────────────
  bot.action(/^remind:(.+)$/, async (ctx) => {
    const invoiceNo = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();
    let order: OrderSummary | null = null;
    try { order = await getOrderByInvoiceNo(invoiceNo); } catch {}
    if (!order) { await ctx.answerCbQuery("⚠️ Order not found."); return; }
    if (!order.telegramChatId?.trim()) {
      await ctx.answerCbQuery("⚠️ Customer has no Telegram linked — cannot send reminder.");
      return;
    }
    const reminderMsg =
      `⏰ *Payment Reminder — Etronin Home*\n\n` +
      `Hi ${safe(order.customerName)}! 👋\n\n` +
      `This is a friendly reminder that your order *\`${invoiceNo}\`* is still awaiting payment.\n\n` +
      (order.products ? `🛒 *Products:* ${safe(order.products)}\n` : "") +
      `💰 *Total Amount:* ${money(order.totalAmount)}\n\n` +
      `Please make payment and tap *📤 Submit Payment Proof* to upload your screenshot.\n\n` +
      `If you have any questions, tap *👨‍💼 Speak to Staff*. Thank you! 🙏`;
    try {
      await ctx.telegram.sendMessage(order.telegramChatId, reminderMsg, { parse_mode: "Markdown" });
      await logReminderSent(invoiceNo, staffId, ts);
      try {
        await ctx.editMessageText(
          `⏰ *Payment reminder sent*\n\n👤 Customer: ${safe(order.customerName)}\n🔖 Order: ${invoiceNo}\n🗓 Sent by ${staffId} at ${ts}`,
          { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } },
        );
      } catch { /* Non-fatal */ }
      await ctx.answerCbQuery(`✅ Reminder sent to ${safe(order.customerName)}`);
    } catch (err) {
      logger.error({ err }, "Failed to send payment reminder");
      await ctx.answerCbQuery("❌ Could not send — customer may not have started the bot.");
    }
  });

  // ── Inline button: ✅ Mark Resolved (Staff Support tickets) ──────────────
  bot.action(/^resolve_tkt:(.+)$/, async (ctx) => {
    const ticketId = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();
    try {
      const found = await markTicketResolved(ticketId, staffId, ts);
      if (!found) { await ctx.answerCbQuery("⚠️ Ticket not found in sheet."); return; }
      const msg = ctx.callbackQuery.message;
      const suffix = `\n\n✅ *Resolved by ${staffId}*\n🗓 ${ts}`;
      try {
        if (msg && "text" in msg) {
          await ctx.editMessageText(msg.text + suffix, { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } });
        } else if (msg && "caption" in msg) {
          await ctx.editMessageCaption((msg.caption ?? "") + suffix, { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } });
        }
      } catch { /* Non-fatal */ }
      await ctx.answerCbQuery(`✅ ${ticketId} marked as Resolved`);
    } catch (err) {
      logger.error({ err }, "Failed to mark ticket resolved");
      await ctx.answerCbQuery("❌ Error updating — please try again.");
    }
  });

  // ── Inline button: ✅ Mark Resolved (Enquiries) ───────────────────────────
  bot.action(/^resolve_enq:(.+)$/, async (ctx) => {
    const enquiryId = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();
    try {
      const found = await markEnquiryResolved(enquiryId, staffId, ts);
      if (!found) { await ctx.answerCbQuery("⚠️ Enquiry not found in sheet."); return; }
      const msg = ctx.callbackQuery.message;
      const suffix = `\n\n✅ *Resolved by ${staffId}*\n🗓 ${ts}`;
      try {
        if (msg && "text" in msg) {
          await ctx.editMessageText(msg.text + suffix, { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } });
        } else if (msg && "caption" in msg) {
          await ctx.editMessageCaption((msg.caption ?? "") + suffix, { parse_mode: "Markdown", reply_markup: { inline_keyboard: [] } });
        }
      } catch { /* Non-fatal */ }
      await ctx.answerCbQuery(`✅ ${enquiryId} marked as Resolved`);
    } catch (err) {
      logger.error({ err }, "Failed to mark enquiry resolved");
      await ctx.answerCbQuery("❌ Error updating — please try again.");
    }
  });

  // ── Main text handler ─────────────────────────────────────────────────────
  bot.on(message("text"), async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();
    const session = getSession(userId);

    // Universal cancel / back to main menu
    if (text === "❌ Cancel" || text === "🔙 Cancel" || text === "🔙 Back to Main Menu") {
      resetSession(userId);
      await sendMenu(ctx);
      return;
    }

    // IDLE — main menu routing
    if (session.state === "IDLE") {
      switch (text) {
        case "📤 Submit Payment Proof":
          setState(userId, "PAY_PROOF_INVOICE");
          await ctx.reply(
            `📤 *Submit Payment Proof*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):\n\nDon't know your Order ID? Use the buttons below.`,
            { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
          );
          return;

        case "🔍 Check Order Status":
          setState(userId, "ORDER_STATUS_INPUT");
          await ctx.reply(
            `🔍 *Check Order Status*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):\n\nDon't know your Order ID? Use the buttons below.`,
            { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
          );
          return;

        case "📄 Request Invoice Copy":
          setState(userId, "INVOICE_COPY_INPUT");
          await ctx.reply(
            `📄 *Request Invoice Copy*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):\n\nDon't know your Order ID? Use the buttons below.`,
            { parse_mode: "Markdown", ...NO_ORDER_ID_KB },
          );
          return;

        case "🎟️ Climate Voucher Enquiry":
          setState(userId, "VOUCHER_PRODUCT");
          await ctx.reply(
            `🎟️ *Climate Voucher Enquiry*\n\nPlease send us the *product link* (URL) or upload a *screenshot* of the product you're interested in:`,
            { parse_mode: "Markdown", ...CANCEL_KB },
          );
          return;

        case "👨‍💼 Speak to Staff":
          setState(userId, "SPEAK_ORDER_ID");
          await ctx.reply(
            `👨‍💼 *Speak to Staff*\n\nPlease enter your *Order ID / Invoice ID* so we can assist you faster.\n\nIf you don't have one, tap the button below.`,
            {
              parse_mode: "Markdown",
              ...Markup.keyboard([["🆕 I don't have an Order ID"], ["❌ Cancel"]]).resize(),
            },
          );
          return;

        case "❓ FAQ / Common Questions":
          setState(userId, "FAQ_MENU");
          await ctx.reply(`❓ *FAQ / Common Questions*\n\nWhat would you like to know?`, {
            parse_mode: "Markdown", ...faqKB(FAQ_TOPICS),
          });
          return;

        default:
          await sendMenu(ctx);
          return;
      }
    }

    // State-based routing
    if (session.state === "STAFF_LOOKUP_ID") return handleStaffLookup(ctx, userId, text);
    if (session.state.startsWith("ORDER_STATUS_")) return handleOrderStatus(ctx, userId, text, session);
    if (session.state.startsWith("INVOICE_COPY_")) return handleInvoiceCopy(ctx, userId, text, session);
    if (session.state.startsWith("PAY_PROOF")) return handlePayProof(ctx, userId, text, session);
    if (session.state.startsWith("VOUCHER_")) return handleVoucher(ctx, userId, text, session);
    if (session.state === "FAQ_MENU") return handleFaq(ctx, userId, text);
    if (session.state.startsWith("SPEAK_")) return handleSpeakToStaff(ctx, userId, text, session);

    await sendMenu(ctx);
  });

  // dropPendingUpdates prevents 409 Conflict on restarts
  bot.launch({ allowedUpdates: ["message", "callback_query"], dropPendingUpdates: true });

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
  logger.info("Etronin Home bot started");
}
