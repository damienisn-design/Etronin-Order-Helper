export const ORDER_STATUSES = [
  "📄 Invoice Created",
  "⏳ Awaiting Payment",
  "📤 Payment Proof Submitted - Awaiting Verification",
  "✅ Paid",
  "🔄 Processing",
  "🚚 Delivery Scheduled",
  "✔️ Completed",
  "⚠️ Issue Raised",
  "❌ Cancelled",
];

export const FAQ_TOPICS = [
  "🚚 Delivery Timeframe",
  "🔧 Installation",
  "💳 Payment Methods",
  "🌿 Climate / CDC Voucher",
  "🛡️ Warranty",
  "🔄 Returns & Exchange",
];

export const FAQ_ANSWERS: Record<string, string> = {
  "🚚 Delivery Timeframe":
    `*Delivery Timeframe*\n\n` +
    `Delivery typically takes *1–3 working days* after payment is confirmed.\n\n` +
    `Our team will contact you to arrange a convenient delivery slot.\n\n` +
    `For urgent deliveries, please tap *👨‍💼 Speak to Staff*.`,

  "🔧 Installation":
    `*Installation*\n\n` +
    `We offer professional installation for:\n` +
    `• Air-conditioners\n` +
    `• Selected home appliances\n\n` +
    `Installation fees vary by product and type of work.\n\n` +
    `Please enquire with our staff when placing your order for an accurate quote.`,

  "💳 Payment Methods":
    `*Payment Methods*\n\n` +
    `We accept the following:\n\n` +
    `• 💳 *PayNow / Bank Transfer* — Transfer to our UEN/account, then upload screenshot via bot\n` +
    `• 💵 *Cash on Delivery* — Pay in cash when your item arrives\n` +
    `• 🌿 *Climate / CDC Voucher on Delivery* — Scanned by our team at delivery\n` +
    `• 🏪 *Card Payment at Showroom* — Visit us in-store\n\n` +
    `After making PayNow/bank transfer, use *📤 Submit Payment Proof* to upload your screenshot.`,

  "🌿 Climate / CDC Voucher":
    `*Climate & CDC Vouchers*\n\n` +
    `*Climate Voucher* — Up to *S$300 off* energy-efficient air-conditioners (3-tick and above)\n\n` +
    `*CDC Voucher* — Community Development Council vouchers accepted for eligible products\n\n` +
    `Our staff will verify voucher eligibility and guide you through the process at delivery.\n\n` +
    `Tap *🎟️ Climate / CDC Voucher Enquiry* on the main menu to submit a product enquiry and check eligibility.`,

  "🛡️ Warranty":
    `*Warranty*\n\n` +
    `Most products come with a *1-year manufacturer warranty*.\n\n` +
    `Extended warranty plans are available for selected brands — ask our staff for details.\n\n` +
    `For warranty claims, please have your *Order ID / Invoice ID* ready and tap *👨‍💼 Speak to Staff*.`,

  "🔄 Returns & Exchange":
    `*Returns & Exchange*\n\n` +
    `Order changes or cancellations can be made *before delivery is arranged*.\n\n` +
    `For post-delivery issues (damaged items, wrong product), please contact us as soon as possible with your Order ID.\n\n` +
    `Tap *👨‍💼 Speak to Staff* and select *📦 Product Question* or *⚠️ Complaint* to raise a case.`,
};

export const VOUCHER_INTENTS = [
  "🌿 Climate Voucher",
  "🏘️ CDC Voucher",
  "🤔 Not sure yet",
  "❌ Not using a voucher",
];
