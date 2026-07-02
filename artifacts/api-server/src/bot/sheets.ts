import { google } from "googleapis";

const SHEET_ID = process.env["GOOGLE_SHEET_ID"];

// Orders sheet column mapping:
// A: Order ID        (1)
// B: Date Created    (2)
// C: Name            (3)
// D: Phone           (4)
// E: Address         (5)
// F: Products        (6)
// G: Total Amount    (7)
// H: Payment Status  (8)
// I: Order Status    (9)
// J: Delivery Status (10)
// K: Voucher Used    (11)
// L: Voucher Amount  (12)
// M: Telegram Chat ID(13)
// N: Notes           (14)
const ORDER_COL = {
  orderId: 1,
  dateCreated: 2,
  name: 3,
  phone: 4,
  address: 5,
  products: 6,
  totalAmount: 7,
  paymentStatus: 8,
  orderStatus: 9,
  deliveryStatus: 10,
  voucherUsed: 11,
  voucherAmount: 12,
  telegramChatId: 13,
  notes: 14,
};

function getAuth() {
  const raw = process.env["GOOGLE_SERVICE_ACCOUNT_JSON"];
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON secret is not set");
  const credentials = JSON.parse(raw) as object;
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
}

function getSheetsClient() {
  const auth = getAuth();
  return google.sheets({ version: "v4", auth });
}

function columnToLetter(colIndex: number): string {
  let col = colIndex;
  let letter = "";
  while (col > 0) {
    const rem = (col - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    col = Math.floor((col - 1) / 26);
  }
  return letter;
}

function stripCurrencySymbol(value: string | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "";
  return raw.replace(/^S\$\s*/i, "");
}

export async function appendRow(sheetName: string, values: string[]) {
  if (!SHEET_ID) throw new Error("GOOGLE_SHEET_ID is not set");
  const sheets = getSheetsClient();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${sheetName}!A1`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [values] },
  });
}

export async function getRows(sheetName: string): Promise<string[][]> {
  if (!SHEET_ID) throw new Error("GOOGLE_SHEET_ID is not set");
  const sheets = getSheetsClient();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${sheetName}!A:Z`,
  });
  return (response.data.values as string[][] | null) ?? [];
}

export async function updateRow(
  sheetName: string,
  rowIndex: number,
  colIndex: number,
  value: string,
) {
  if (!SHEET_ID) throw new Error("GOOGLE_SHEET_ID is not set");
  const sheets = getSheetsClient();
  const col = columnToLetter(colIndex);
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `${sheetName}!${col}${rowIndex}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[value]] },
  });
}

// ── Sheet initialisation ───────────────────────────────────────────────────────

export async function ensureSheetHeaders() {
  if (!SHEET_ID) return;
  const sheets = getSheetsClient();

  const sheetDefs: Record<string, string[]> = {
    Orders: [
      "Order ID", "Date Created", "Name", "Phone", "Address",
      "Products", "Total Amount", "Payment Status", "Order Status",
      "Delivery Status", "Voucher Used", "Voucher Amount", "Telegram Chat ID", "Notes",
    ],
    "Customer Profiles": [
      "Telegram Chat ID", "Name", "Phone", "Last Updated",
    ],
    Payments: [
      "Payment ID", "Order ID", "Payment Method", "Amount Paid", "Payment Status",
      "Proof Submitted", "Proof Submitted Date", "Proof File ID",
      "Staff Verified By", "Staff Verified Date", "Customer Chat ID", "Remarks",
    ],
    Enquiries: [
      "Enquiry ID", "Date Created", "Name", "Phone", "Telegram Username",
      "Enquiry Type", "Product Link / Screenshot", "Voucher Intent",
      "Message", "Status", "Staff Remarks",
    ],
    "Staff Support": [
      "Ticket ID", "Date", "Name", "Phone", "Category", "Message", "Photo",
      "Status", "Resolved By", "Resolved Date",
    ],
  };

  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const existingTitles = new Set(
    (meta.data.sheets ?? []).map((s) => s.properties?.title ?? ""),
  );

  const addRequests = Object.keys(sheetDefs)
    .filter((name) => !existingTitles.has(name))
    .map((title) => ({ addSheet: { properties: { title } } }));

  if (addRequests.length > 0) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests: addRequests },
    });
  }

  for (const [name, headers] of Object.entries(sheetDefs)) {
    const rows = await getRows(name);
    if (rows.length === 0) {
      await appendRow(name, headers);
    }
  }
}

// ── Order helpers ──────────────────────────────────────────────────────────────

export interface OrderSummary {
  invoiceNo: string;
  customerName: string;
  phone: string;
  address: string;
  products: string;
  totalAmount: string;
  paymentStatus: string;
  orderStatus: string;
  deliveryStatus: string;
  voucherUsed: string;
  voucherAmount: string;
  telegramChatId: string;
  notes: string;
}

function rowToOrderSummary(row: string[]): OrderSummary {
  return {
    invoiceNo: row[ORDER_COL.orderId - 1] ?? "",
    customerName: row[ORDER_COL.name - 1] ?? "",
    phone: row[ORDER_COL.phone - 1] ?? "",
    address: row[ORDER_COL.address - 1] ?? "",
    products: row[ORDER_COL.products - 1] ?? "",
    totalAmount: stripCurrencySymbol(row[ORDER_COL.totalAmount - 1]),
    paymentStatus: row[ORDER_COL.paymentStatus - 1] ?? "",
    orderStatus: row[ORDER_COL.orderStatus - 1] ?? "",
    deliveryStatus: row[ORDER_COL.deliveryStatus - 1] ?? "",
    voucherUsed: row[ORDER_COL.voucherUsed - 1] ?? "",
    voucherAmount: row[ORDER_COL.voucherAmount - 1] ?? "",
    telegramChatId: row[ORDER_COL.telegramChatId - 1] ?? "",
    notes: row[ORDER_COL.notes - 1] ?? "",
  };
}

export async function getOrderByInvoiceNo(invoiceNo: string): Promise<OrderSummary | null> {
  const rows = await getRows("Orders");
  const key = invoiceNo.trim().toUpperCase();
  const row = rows.slice(1).find((r) => (r[0] ?? "").trim().toUpperCase() === key);
  return row ? rowToOrderSummary(row) : null;
}

// Search all orders for a given phone number (normalised).
export async function getOrdersByPhone(phone: string): Promise<OrderSummary[]> {
  const rows = await getRows("Orders");
  const cleanPhone = (p: string) =>
    p.replace(/[\s\-\(\)]/g, "").replace(/^(\+65|65)/, "");
  const target = cleanPhone(phone);
  return rows
    .slice(1)
    .filter((r) => cleanPhone(r[ORDER_COL.phone - 1] ?? "") === target)
    .map(rowToOrderSummary);
}

// Customer Profiles sheet column mapping:
// A (1): Telegram Chat ID
// B (2): Name
// C (3): Phone
// D (4): Last Updated
const PROFILE_COL = { chatId: 1, name: 2, phone: 3, lastUpdated: 4 };

// Look up saved name + phone for a Telegram Chat ID.
// Priority: Customer Profiles sheet (source of truth) → Orders sheet (legacy fallback).
export async function getCustomerByTelegramId(
  chatId: string,
): Promise<{ name: string; phone: string } | null> {
  const trimId = chatId.trim();

  // 1. Check Customer Profiles (most recent / updated by the user themselves)
  try {
    const profileRows = await getRows("Customer Profiles");
    const profileMatch = [...profileRows.slice(1)]
      .reverse()
      .find((r) => (r[PROFILE_COL.chatId - 1] ?? "").trim() === trimId);
    if (profileMatch) {
      const name = (profileMatch[PROFILE_COL.name - 1] ?? "").trim();
      const phone = (profileMatch[PROFILE_COL.phone - 1] ?? "").trim();
      if (name && phone) return { name, phone };
    }
  } catch { /* Fall through to Orders */ }

  // 2. Fallback: Orders sheet (for customers who submitted payment proof previously)
  const rows = await getRows("Orders");
  const match = [...rows.slice(1)]
    .reverse()
    .find((r) => (r[ORDER_COL.telegramChatId - 1] ?? "").trim() === trimId);
  if (!match) return null;
  const name = (match[ORDER_COL.name - 1] ?? "").trim();
  const phone = (match[ORDER_COL.phone - 1] ?? "").trim();
  if (!name || !phone) return null;
  return { name, phone };
}

// Create or update the customer's profile in the Customer Profiles sheet.
// If a row already exists for this Telegram Chat ID, overwrite Name, Phone, Last Updated.
// If not, append a new row.
export async function upsertCustomerProfile(
  chatId: string,
  name: string,
  phone: string,
  ts: string,
): Promise<void> {
  if (!SHEET_ID) throw new Error("GOOGLE_SHEET_ID is not set");
  const trimId = chatId.trim();
  const rows = await getRows("Customer Profiles");
  const idx = rows.findIndex(
    (r, i) => i > 0 && (r[PROFILE_COL.chatId - 1] ?? "").trim() === trimId,
  );
  if (idx !== -1) {
    // Existing row — overwrite name, phone, last updated
    const sheetRow = idx + 1;
    await updateRow("Customer Profiles", sheetRow, PROFILE_COL.name, name);
    await updateRow("Customer Profiles", sheetRow, PROFILE_COL.phone, phone);
    await updateRow("Customer Profiles", sheetRow, PROFILE_COL.lastUpdated, ts);
  } else {
    // New row
    await appendRow("Customer Profiles", [trimId, name, phone, ts]);
  }
}

export async function updatePaymentProof(
  invoiceNo: string,
  fileId: string,
  ts: string,
  customerChatId: string,
): Promise<boolean> {
  const key = invoiceNo.trim().toUpperCase();
  const STATUS = "Payment Proof Submitted - Awaiting Verification";

  const orderRows = await getRows("Orders");
  const orderIdx = orderRows.findIndex(
    (r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key,
  );
  if (orderIdx === -1) return false;

  const orderSheetRow = orderIdx + 1;
  await updateRow("Orders", orderSheetRow, ORDER_COL.paymentStatus, STATUS);
  await updateRow("Orders", orderSheetRow, ORDER_COL.telegramChatId, customerChatId);

  const payRows = await getRows("Payments");
  const payIdx = payRows.findIndex(
    (r, i) => i > 0 && (r[1] ?? "").trim().toUpperCase() === key,
  );

  if (payIdx === -1) {
    await appendRow("Payments", [
      generateId("PAY"), key, "PayNow / Bank Transfer",
      orderRows[orderIdx]?.[ORDER_COL.totalAmount - 1] ?? "",
      STATUS, "Yes", ts, fileId, "", "", customerChatId, "Proof sent to staff group",
    ]);
  } else {
    const paySheetRow = payIdx + 1;
    await updateRow("Payments", paySheetRow, 5, STATUS);
    await updateRow("Payments", paySheetRow, 6, "Yes");
    await updateRow("Payments", paySheetRow, 7, ts);
    await updateRow("Payments", paySheetRow, 8, fileId);
    await updateRow("Payments", paySheetRow, 11, customerChatId);
    await updateRow("Payments", paySheetRow, 12, "Proof sent to staff group");
  }

  return true;
}

export async function updateOrderPaid(
  invoiceNo: string,
  staffId: string,
  ts: string,
): Promise<string | null> {
  const key = invoiceNo.trim().toUpperCase();
  let customerChatId: string | null = null;

  const orderRows = await getRows("Orders");
  const orderIdx = orderRows.findIndex(
    (r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key,
  );
  if (orderIdx !== -1) {
    const orderSheetRow = orderIdx + 1;
    await updateRow("Orders", orderSheetRow, ORDER_COL.paymentStatus, "Paid");
    await updateRow("Orders", orderSheetRow, ORDER_COL.orderStatus, "Processing");
    customerChatId = orderRows[orderIdx]?.[ORDER_COL.telegramChatId - 1] ?? null;
  }

  const payRows = await getRows("Payments");
  const payIdx = payRows.findIndex(
    (r, i) => i > 0 && (r[1] ?? "").trim().toUpperCase() === key,
  );
  if (payIdx !== -1) {
    const paySheetRow = payIdx + 1;
    await updateRow("Payments", paySheetRow, 5, "Paid");
    await updateRow("Payments", paySheetRow, 9, staffId);
    await updateRow("Payments", paySheetRow, 10, ts);
    customerChatId = customerChatId ?? payRows[payIdx]?.[10] ?? null;
  }

  return customerChatId;
}

export async function logInvoiceCopyRequest(invoiceNo: string, ts: string): Promise<boolean> {
  const key = invoiceNo.trim().toUpperCase();
  const rows = await getRows("Orders");
  const rowIdx = rows.findIndex(
    (r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key,
  );
  if (rowIdx === -1) return false;
  const existing = rows[rowIdx]?.[ORDER_COL.notes - 1] ?? "";
  const updated = existing
    ? `${existing}; Invoice copy requested ${ts}`
    : `Invoice copy requested ${ts}`;
  await updateRow("Orders", rowIdx + 1, ORDER_COL.notes, updated);
  return true;
}

// Append a Climate Voucher / CDC enquiry to the Enquiries sheet.
export async function appendEnquiry(values: {
  enquiryId: string;
  dateCreated: string;
  name: string;
  phone: string;
  telegramUsername: string;
  enquiryType: string;
  productLink: string;
  voucherIntent: string;
  message: string;
}): Promise<void> {
  await appendRow("Enquiries", [
    values.enquiryId,
    values.dateCreated,
    values.name,
    values.phone,
    values.telegramUsername,
    values.enquiryType,
    values.productLink,
    values.voucherIntent,
    values.message,
    "Open",
    "",
  ]);
}

// Log a payment reminder in the order's Notes column.
// Append a note/remark to an order's Notes column.
export async function appendToOrderNotes(invoiceNo: string, note: string): Promise<boolean> {
  const key = invoiceNo.trim().toUpperCase();
  const rows = await getRows("Orders");
  const idx = rows.findIndex((r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key);
  if (idx === -1) return false;
  const existing = (rows[idx]?.[ORDER_COL.notes - 1] ?? "").trim();
  await updateRow("Orders", idx + 1, ORDER_COL.notes, existing ? `${existing}; ${note}` : note);
  return true;
}

// Update the Order Status and/or Payment Status for an order.
// Returns whether the order was found and the customer's Telegram Chat ID (if any).
export async function updateOrderStatus(
  invoiceNo: string,
  orderStatus: string | null,
  paymentStatus: string | null,
  staffId: string,
  ts: string,
): Promise<{ found: boolean; telegramChatId: string | null }> {
  const key = invoiceNo.trim().toUpperCase();
  const rows = await getRows("Orders");
  const idx = rows.findIndex((r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key);
  if (idx === -1) return { found: false, telegramChatId: null };
  const sheetRow = idx + 1;
  if (paymentStatus) await updateRow("Orders", sheetRow, ORDER_COL.paymentStatus, paymentStatus);
  if (orderStatus) await updateRow("Orders", sheetRow, ORDER_COL.orderStatus, orderStatus);
  const label = orderStatus ?? paymentStatus ?? "unknown";
  const note = `Status → ${label} (by ${staffId}, ${ts})`;
  const existing = (rows[idx]?.[ORDER_COL.notes - 1] ?? "").trim();
  await updateRow("Orders", sheetRow, ORDER_COL.notes, existing ? `${existing}; ${note}` : note);
  const telegramChatId = (rows[idx]?.[ORDER_COL.telegramChatId - 1] ?? "").trim() || null;
  return { found: true, telegramChatId };
}

export async function logReminderSent(
  invoiceNo: string,
  staffId: string,
  ts: string,
): Promise<void> {
  const key = invoiceNo.trim().toUpperCase();
  const rows = await getRows("Orders");
  const idx = rows.findIndex((r, i) => i > 0 && (r[0] ?? "").trim().toUpperCase() === key);
  if (idx === -1) return;
  const existing = (rows[idx]?.[ORDER_COL.notes - 1] ?? "").trim();
  const entry = `Reminder sent by ${staffId} on ${ts}`;
  const updated = existing ? `${existing}; ${entry}` : entry;
  await updateRow("Orders", idx + 1, ORDER_COL.notes, updated);
}

// Mark a Staff Support ticket as Resolved.
// Staff Support cols: 1=Ticket ID … 8=Status, 9=Resolved By, 10=Resolved Date
export async function markTicketResolved(
  ticketId: string,
  staffId: string,
  ts: string,
): Promise<boolean> {
  const rows = await getRows("Staff Support");
  const idx = rows.findIndex((r, i) => i > 0 && (r[0] ?? "").trim() === ticketId);
  if (idx === -1) return false;
  const rowNum = idx + 1;
  await updateRow("Staff Support", rowNum, 8, "Resolved");
  await updateRow("Staff Support", rowNum, 9, staffId);
  await updateRow("Staff Support", rowNum, 10, ts);
  return true;
}

// Mark an Enquiry as Resolved.
// Enquiries cols: 1=Enquiry ID … 10=Status, 11=Staff Remarks
export async function markEnquiryResolved(
  enquiryId: string,
  staffId: string,
  ts: string,
): Promise<boolean> {
  const rows = await getRows("Enquiries");
  const idx = rows.findIndex((r, i) => i > 0 && (r[0] ?? "").trim() === enquiryId);
  if (idx === -1) return false;
  const rowNum = idx + 1;
  await updateRow("Enquiries", rowNum, 10, "Resolved");
  await updateRow("Enquiries", rowNum, 11, `Resolved by ${staffId} on ${ts}`);
  return true;
}

export function generateId(prefix: string): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const rand = Math.floor(100 + Math.random() * 900);
  return `${prefix}-${date}-${rand}`;
}

export function sgTimestamp(): string {
  return new Date().toLocaleString("en-SG", { timeZone: "Asia/Singapore" });
}
