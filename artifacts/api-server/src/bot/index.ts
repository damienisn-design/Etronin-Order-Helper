import { Telegraf, Markup, type Context } from "telegraf";
import { message } from "telegraf/filters";
import {
  appendEnquiry,
  appendRow,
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
  updatePaymentProof,
  type OrderSummary,
} from "./sheets.js";
import { FAQ_ANSWERS, FAQ_TOPICS, VOUCHER_INTENTS } from "./faq-data.js";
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

// Customer-facing order card: all fields except email/payment method.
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

// Build a keyboard from a list of orders (for phone-search results).
function orderPickKB(orders: OrderSummary[]): ReturnType<typeof Markup.keyboard> {
  const rows = orders.map((o) => {
    const label = `${safe(o.invoiceNo)} — ${safe(o.products, "Order").slice(0, 25)} (${safe(o.orderStatus, safe(o.paymentStatus, "—"))})`;
    return [label];
  });
  rows.push(["❌ Cancel"]);
  return Markup.keyboard(rows).resize();
}

// Try to look up existing customer details for a given Telegram user ID.
async function tryGetSavedDetails(
  userId: number,
): Promise<{ name: string; phone: string } | null> {
  try {
    return await getCustomerByTelegramId(String(userId));
  } catch {
    return null;
  }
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

  const awaitingPayment = (order.paymentStatus ?? "").toLowerCase().includes("awaiting");
  const hasTelegramId = !!(order.telegramChatId ?? "").trim();

  // Send card with main menu, then offer reminder button if eligible
  await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });

  if (awaitingPayment && hasTelegramId) {
    const alreadySent = (order.notes ?? "").includes("Reminder sent");
    const label = alreadySent
      ? "⏰ Send Another Payment Reminder"
      : "⏰ Send Payment Reminder";
    await ctx.reply(
      `💡 This order is *awaiting payment* and the customer has Telegram linked.${alreadySent ? "\n_(A reminder was previously sent — see Notes above)_" : ""}`,
      {
        parse_mode: "Markdown",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback(label, `remind:${order.invoiceNo}`)],
        ]).reply_markup,
      },
    );
  }
}

// ── CHECK ORDER STATUS ─────────────────────────────────────────────────────────
async function handleOrderStatus(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "ORDER_STATUS_INPUT": {
      if (text === "🔍 Search by Phone Number") {
        setState(userId, "ORDER_STATUS_PHONE");
        await ctx.reply(
          `📱 Enter your *Singapore phone number* to search for your orders:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      if (text === "🆕 I don't have an Order ID") {
        resetSession(userId);
        await ctx.reply(
          `If you haven't received an Order ID yet, please speak to our staff.`,
          MAIN_MENU,
        );
        return;
      }

      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}
      resetSession(userId);

      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nTap *🔍 Check Order Status* again and choose *Search by Phone Number*, or tap *👨‍💼 Speak to Staff* for help.`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
        return;
      }

      let msg = formatOrderCard(order);
      // Payment reminder
      const ps = (order.paymentStatus ?? "").toLowerCase();
      if (ps.includes("awaiting payment") || ps.includes("pending payment")) {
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
      resetSession(userId);

      if (orders.length === 0) {
        await ctx.reply(
          `❌ No orders found for phone number *${text}*.\n\nPlease check the number or tap *👨‍💼 Speak to Staff* for help.`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
        return;
      }
      if (orders.length === 1) {
        let msg = formatOrderCard(orders[0]!);
        const ps = (orders[0]!.paymentStatus ?? "").toLowerCase();
        if (ps.includes("awaiting payment") || ps.includes("pending payment")) {
          msg += `\n⚠️ *Action Required:* Your order is awaiting payment. Please tap *📤 Submit Payment Proof* after transferring.`;
        }
        await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
        return;
      }
      // Multiple — let customer pick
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
      const order = ids.find((id) => invNo.toUpperCase().includes(id.toUpperCase()));
      if (!order) {
        await ctx.reply("Please tap one of the order options below.", orderPickKB(
          ids.map((id) => ({ invoiceNo: id } as OrderSummary)),
        ));
        return;
      }
      let found: OrderSummary | null = null;
      try { found = await getOrderByInvoiceNo(order); } catch {}
      resetSession(userId);
      if (found) {
        await ctx.reply(formatOrderCard(found), { parse_mode: "Markdown", ...MAIN_MENU });
      } else {
        await ctx.reply("❌ Could not load that order. Please try again.", MAIN_MENU);
      }
      break;
    }
  }
}

// ── REQUEST INVOICE COPY ───────────────────────────────────────────────────────
async function handleInvoiceCopy(ctx: Context, userId: number, text: string) {
  const invNo = text.trim().toUpperCase();
  let order: OrderSummary | null = null;
  try { order = await getOrderByInvoiceNo(invNo); } catch {}
  resetSession(userId);

  if (!order) {
    await ctx.reply(
      `❌ Order ID *${invNo}* was not found. Please check and try again, or tap *👨‍💼 Speak to Staff*.`,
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
        `📄 *Invoice Copy Requested*\n\nOrder ID: ${invNo}\nCustomer: ${safe(order.customerName)}\nPhone: ${safe(order.phone)}\nTime: ${ts}\n\nPlease resend the invoice to the customer.`,
        { parse_mode: "Markdown" },
      );
    } catch {}
  }

  let msg = `📄 *Invoice Copy Request Received*\n\n`;
  msg += formatOrderCard(order);
  msg += `\n\nYour request has been logged. Our staff will resend your invoice shortly.\nFor urgent requests, tap *👨‍💼 Speak to Staff*.`;
  await ctx.reply(msg, { parse_mode: "Markdown", ...MAIN_MENU });
}

// ── SUBMIT PAYMENT PROOF ───────────────────────────────────────────────────────
async function handlePayProof(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "PAY_PROOF_INVOICE": {
      if (text === "🔍 Search by Phone Number") {
        setState(userId, "PAY_PROOF_INVOICE_PHONE");
        await ctx.reply(
          `📱 Enter your *Singapore phone number* to find your order:`,
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
        return;
      }
      if (text === "🆕 I don't have an Order ID") {
        resetSession(userId);
        await ctx.reply(
          `Please ask your sales contact for your Invoice / Order ID first, or tap *👨‍💼 Speak to Staff* for help.`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
        return;
      }

      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}

      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found. Please double-check and try again.`,
          { parse_mode: "Markdown", ...CANCEL_KB },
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
        await ctx.reply(
          `❌ No orders found for *${text}*. Please check or tap *👨‍💼 Speak to Staff*.`,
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
      const order = ids.find((id) => invNo.toUpperCase().includes(id.toUpperCase()));
      if (!order) {
        await ctx.reply("Please tap one of the order options below.", CANCEL_KB);
        return;
      }
      let found: OrderSummary | null = null;
      try { found = await getOrderByInvoiceNo(order); } catch {}
      if (found) {
        await showProofOrderConfirm(ctx, userId, found);
      } else {
        await ctx.reply("❌ Could not load that order. Please try again.", CANCEL_KB);
      }
      break;
    }

    case "PAY_PROOF_PHOTO": {
      await ctx.reply(
        "📷 Please *upload a screenshot or photo* of your payment proof.",
        { parse_mode: "Markdown", ...CANCEL_KB },
      );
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
          [Markup.button.callback("✅ Mark as Paid", `paid:${invoiceNo}`)],
        ]).reply_markup,
      });
    }

    resetSession(userId);
    await ctx.reply(
      `✅ *Payment proof submitted!*\n\n` +
        `🔖 *Order ID:* \`${invoiceNo}\`\n` +
        `📌 *Status:* Payment Proof Submitted - Awaiting Verification\n\n` +
        `Our staff will verify and update your order status. Thank you! 🙏`,
      { parse_mode: "Markdown", ...MAIN_MENU },
    );
  } catch (err) {
    logger.error({ err }, "Failed to submit payment proof");
    await ctx.reply("❌ Something went wrong. Please try again or contact us.", MAIN_MENU);
    resetSession(userId);
  }
}

// ── CLIMATE / CDC VOUCHER ENQUIRY ──────────────────────────────────────────────
async function handleVoucher(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "VOUCHER_PRODUCT": {
      // Text product link entered
      setState(userId, "VOUCHER_INTENT", { voucherProduct: text.trim() });
      await ctx.reply(
        `Are you planning to use a *Climate Voucher* for this purchase?`,
        choiceKB(VOUCHER_INTENTS),
      );
      break;
    }

    case "VOUCHER_INTENT": {
      if (!VOUCHER_INTENTS.includes(text)) {
        await ctx.reply("Please select one of the options below:", choiceKB(VOUCHER_INTENTS));
        return;
      }
      setState(userId, "VOUCHER_INTENT", { voucherIntent: text });

      // Check for saved customer details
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
          parse_mode: "Markdown",
          ...CANCEL_KB,
        });
      }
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
          { parse_mode: "Markdown", ...CANCEL_KB },
        );
      } else if (text === "✏️ Update my details") {
        setState(userId, "VOUCHER_NAME");
        await ctx.reply(`👤 Please enter your *full name*:`, {
          parse_mode: "Markdown",
          ...CANCEL_KB,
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
        parse_mode: "Markdown",
        ...CANCEL_KB,
      });
      break;
    }

    case "VOUCHER_PHONE": {
      if (!isValidSGPhone(text)) {
        await ctx.reply(
          "❌ Please enter a valid Singapore mobile number starting with 8 or 9 (e.g. 91234567).",
          CANCEL_KB,
        );
        return;
      }
      setState(userId, "VOUCHER_REMARKS", { voucherPhone: text.trim() });
      await ctx.reply(
        `📝 Any *remarks or additional details*? (e.g. delivery area, preferred timing, questions)\n\nOr tap ❌ Cancel to skip.`,
        { parse_mode: "Markdown", ...CANCEL_KB },
      );
      break;
    }

    case "VOUCHER_REMARKS": {
      await submitVoucherEnquiry(ctx, userId, session, text === "❌ Cancel" ? "" : text);
      break;
    }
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
  const voucherIntent = d["voucherIntent"] ?? "Not specified";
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
      voucherIntent,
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
        `🌿 Voucher Intent: ${voucherIntent}\n` +
        `🗓 Time: ${ts}\n\n` +
        `*Product:*\n${productDisplay}\n\n` +
        (remarks ? `*Remarks:*\n${remarks}\n\n` : "") +
        `*Action Required:*\nVerify stock, voucher eligibility, final price, and contact customer.`;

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
      `✅ *Voucher Enquiry Submitted!*\n\n` +
        `🎫 *Enquiry ID:* \`${enquiryId}\`\n\n` +
        `Our staff will verify the product eligibility and contact you at *${phone}* shortly. Thank you! 🙏`,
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
      resetSession(userId);
      await ctx.reply(answer, { parse_mode: "Markdown", ...MAIN_MENU });
      return;
    }
  }
  // Re-show FAQ menu
  setState(userId, "FAQ_MENU");
  await ctx.reply(
    `❓ *FAQ / Common Questions*\n\nWhat would you like to know?`,
    { parse_mode: "Markdown", ...choiceKB(FAQ_TOPICS) },
  );
}

// ── SPEAK TO STAFF ─────────────────────────────────────────────────────────────
async function handleSpeakToStaff(ctx: Context, userId: number, text: string, session: Session) {
  switch (session.state) {
    case "SPEAK_ORDER_ID": {
      if (text === "🆕 I don't have an Order ID") {
        // Check for saved details first
        const saved = await tryGetSavedDetails(userId);
        if (saved) {
          setState(userId, "SPEAK_CONFIRM_DETAILS", {
            speakOrderId: "",
            savedName: saved.name,
            savedPhone: saved.phone,
          });
          await ctx.reply(
            `We found your previous details:\n\n👤 *Name:* ${saved.name}\n📱 *Phone:* ${saved.phone}\n\nAre these still correct?`,
            { parse_mode: "Markdown", ...CONFIRM_DETAILS_KB },
          );
        } else {
          setState(userId, "SPEAK_NAME_NO_ORDER", { speakOrderId: "" });
          await ctx.reply(`Please enter your *full name*:`, {
            parse_mode: "Markdown",
            ...CANCEL_KB,
          });
        }
        return;
      }

      const invNo = text.trim().toUpperCase();
      let order: OrderSummary | null = null;
      try { order = await getOrderByInvoiceNo(invNo); } catch {}

      if (!order) {
        await ctx.reply(
          `❌ Order ID *${invNo}* was not found.\n\nPlease double-check your Order ID, or tap *I don't have an Order ID* to continue anyway.`,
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
          parse_mode: "Markdown",
          ...CANCEL_KB,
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
        await ctx.reply("Please select a category:", choiceKB(SPEAK_CATEGORIES));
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

// ── NEW CUSTOMER (reached from Speak to Staff if no order) ────────────────────
async function handleNewCustomerFlow(
  ctx: Context,
  userId: number,
  text: string,
  session: Session,
) {
  switch (session.state) {
    case "NEW_CUST_NAME":
      if (!isValidName(text)) {
        await ctx.reply("❌ Please enter your full name, e.g. Tan Wei Ming.", CANCEL_KB);
        return;
      }
      setState(userId, "NEW_CUST_PHONE", { ncName: text.trim() });
      await ctx.reply(`📱 What is your *Singapore phone number*?`, {
        parse_mode: "Markdown",
        ...CANCEL_KB,
      });
      break;

    case "NEW_CUST_PHONE":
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
      break;

    case "NEW_CUST_MESSAGE": {
      const d = session.data;
      const ts = sgTimestamp();
      const ticketId = generateId("TKT");
      const telegramUser = ctx.from?.username ? `@${ctx.from.username}` : `ID:${userId}`;

      try {
        await appendRow("Staff Support", [
          ticketId, ts, d["ncName"] ?? "", d["ncPhone"] ?? "",
          "New Customer Enquiry", text, "", "Issue Raised",
        ]);

        const staffGroupId = process.env["STAFF_GROUP_CHAT_ID"];
        if (staffGroupId) {
          await ctx.telegram.sendMessage(
            staffGroupId,
            `🆕 *New Customer Enquiry*\n\n🎫 Ticket: ${ticketId}\n👤 Name: ${d["ncName"] ?? ""}\n📱 Phone: ${d["ncPhone"] ?? ""}\n💬 Telegram: ${telegramUser}\n🗓 Time: ${ts}\n\n*Message:*\n${text}`,
            {
              parse_mode: "Markdown",
              reply_markup: Markup.inlineKeyboard([
                [Markup.button.callback("✅ Mark Resolved", `resolve_tkt:${ticketId}`)],
              ]).reply_markup,
            },
          );
        }

        resetSession(userId);
        await ctx.reply(
          `✅ *Message sent!*\n\n🎫 Ticket: \`${ticketId}\`\n\nA staff member will contact you at *${d["ncPhone"] ?? ""}* shortly. Thank you!`,
          { parse_mode: "Markdown", ...MAIN_MENU },
        );
      } catch (err) {
        logger.error({ err }, "Failed to save new customer ticket");
        await ctx.reply("❌ Something went wrong. Please try again.", MAIN_MENU);
        resetSession(userId);
      }
      break;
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
    await ctx.reply(
      `🔍 *Staff Order Lookup*\n\nEnter the *Order ID / Invoice ID* to look up:`,
      { parse_mode: "Markdown", ...CANCEL_KB },
    );
  });

  // ── Photo handler ─────────────────────────────────────────────────────────
  bot.on(message("photo"), async (ctx) => {
    const userId = ctx.from.id;
    const session = getSession(userId);
    const photo = ctx.message.photo[ctx.message.photo.length - 1]!;
    const fileId = photo.file_id;

    if (session.state === "PAY_PROOF_PHOTO") {
      await submitPaymentProof(ctx, userId, session, fileId);
    } else if (session.state === "VOUCHER_PRODUCT") {
      // Customer uploaded a product screenshot instead of a link
      setState(userId, "VOUCHER_INTENT", { voucherProduct: "[Product screenshot]", voucherPhotoId: fileId });
      await ctx.reply(
        `📷 Product screenshot received!\n\nAre you planning to use a *Climate Voucher* for this purchase?`,
        choiceKB(VOUCHER_INTENTS),
      );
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

  // ── Main text handler ─────────────────────────────────────────────────────
  bot.on(message("text"), async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();
    const session = getSession(userId);

    // Universal cancel
    if (text === "❌ Cancel" || text === "🔙 Cancel") {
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
            `📄 *Request Invoice Copy*\n\nPlease enter your *Order ID / Invoice ID* (e.g. INV-0001):`,
            { parse_mode: "Markdown", ...CANCEL_KB },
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
          await ctx.reply(
            `❓ *FAQ / Common Questions*\n\nWhat would you like to know?`,
            { parse_mode: "Markdown", ...choiceKB(FAQ_TOPICS) },
          );
          return;

        default:
          await sendMenu(ctx);
          return;
      }
    }

    // State-based routing
    if (session.state === "STAFF_LOOKUP_ID") return handleStaffLookup(ctx, userId, text);
    if (session.state.startsWith("ORDER_STATUS_")) return handleOrderStatus(ctx, userId, text, session);
    if (session.state === "INVOICE_COPY_INPUT") return handleInvoiceCopy(ctx, userId, text);
    if (session.state.startsWith("PAY_PROOF")) return handlePayProof(ctx, userId, text, session);
    if (session.state.startsWith("VOUCHER_")) return handleVoucher(ctx, userId, text, session);
    if (session.state === "FAQ_MENU") return handleFaq(ctx, userId, text);
    if (session.state.startsWith("SPEAK_")) return handleSpeakToStaff(ctx, userId, text, session);
    if (session.state.startsWith("NEW_CUST_")) return handleNewCustomerFlow(ctx, userId, text, session);

    await sendMenu(ctx);
  });

  // ── Inline button: ⏰ Send Payment Reminder ──────────────────────────────
  bot.action(/^remind:(.+)$/, async (ctx) => {
    const invoiceNo = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();

    let order: OrderSummary | null = null;
    try { order = await getOrderByInvoiceNo(invoiceNo); } catch {}

    if (!order) {
      await ctx.answerCbQuery("⚠️ Order not found.");
      return;
    }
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
      if (!found) {
        await ctx.answerCbQuery("⚠️ Ticket not found in sheet.");
        return;
      }

      const msg = ctx.callbackQuery.message;
      const suffix = `\n\n✅ *Resolved by ${staffId}*\n🗓 ${ts}`;
      try {
        if (msg && "text" in msg) {
          await ctx.editMessageText(msg.text + suffix, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: [] },
          });
        } else if (msg && "caption" in msg) {
          await ctx.editMessageCaption((msg.caption ?? "") + suffix, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: [] },
          });
        }
      } catch { /* Non-fatal — message may be too old to edit */ }

      await ctx.answerCbQuery(`✅ ${ticketId} marked as Resolved`);
    } catch (err) {
      logger.error({ err }, "Failed to mark ticket resolved");
      await ctx.answerCbQuery("❌ Error updating — please try again.");
    }
  });

  // ── Inline button: ✅ Mark Resolved (Voucher / Enquiries) ────────────────
  bot.action(/^resolve_enq:(.+)$/, async (ctx) => {
    const enquiryId = ctx.match[1]!;
    const staffId = ctx.from?.username ? `@${ctx.from.username}` : String(ctx.from?.id ?? "unknown");
    const ts = sgTimestamp();

    try {
      const found = await markEnquiryResolved(enquiryId, staffId, ts);
      if (!found) {
        await ctx.answerCbQuery("⚠️ Enquiry not found in sheet.");
        return;
      }

      const msg = ctx.callbackQuery.message;
      const suffix = `\n\n✅ *Resolved by ${staffId}*\n🗓 ${ts}`;
      try {
        if (msg && "text" in msg) {
          await ctx.editMessageText(msg.text + suffix, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: [] },
          });
        } else if (msg && "caption" in msg) {
          await ctx.editMessageCaption((msg.caption ?? "") + suffix, {
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: [] },
          });
        }
      } catch { /* Non-fatal */ }

      await ctx.answerCbQuery(`✅ ${enquiryId} marked as Resolved`);
    } catch (err) {
      logger.error({ err }, "Failed to mark enquiry resolved");
      await ctx.answerCbQuery("❌ Error updating — please try again.");
    }
  });

  // dropPendingUpdates prevents 409 Conflict on restarts
  bot.launch({ allowedUpdates: ["message", "callback_query"], dropPendingUpdates: true });

  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
  logger.info("Etronin Home bot started");
}
