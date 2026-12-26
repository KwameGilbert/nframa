// The Ghana banks people can be paid at, with each gateway's own code for them. Adding a bank or a gateway's code is a
// change here only. Paystack's codes are from its GET /bank?currency=GHS, Hubtel's from its Send to Bank docs.
export interface Bank {
  // What apps send and saved accounts keep, whichever gateway is on: Paystack's code, or Hubtel's where Paystack has none.
  code: string;
  name: string;
  // Each gateway's code. A gateway that isn't here can't pay this bank.
  codes: Partial<Record<string, string>>;
}

const bank = (name: string, paystack: string | null, hubtel: string | null): Bank => ({
  code: (paystack ?? hubtel) as string,
  name,
  codes: { ...(paystack && { paystack }), ...(hubtel && { hubtel }) },
});

// By name, the order apps show them in.
export const BANKS: Bank[] = [
  bank("Absa Bank", "030100", "300303"),
  bank("Access Bank", "280100", "300329"),
  bank("Adehyeman Savings and Loans", "300345", null),
  bank("Affinity Ghana Savings and Loans", "300341", null),
  bank("Agricultural Development Bank (ADB)", "080100", "300307"),
  bank("ARB Apex Bank", "070101", "300306"),
  bank("Bank of Africa", "210100", "300320"),
  bank("Best Point Savings and Loans", "300335", null),
  bank("CalBank", "140100", "300313"),
  bank("Consolidated Bank Ghana (CBG)", "340100", "300331"),
  bank("Ecobank Ghana", "130100", "300312"),
  bank("FBNBank", "200100", "300319"),
  bank("Fidelity Bank", "240100", "300323"),
  bank("First Atlantic Bank", "170100", "300316"),
  bank("First National Bank", "330100", "300334"),
  bank("GCB Bank", "040100", "300304"),
  bank("GHL Bank", null, "300362"),
  bank("Guaranty Trust Bank (GTBank)", "230100", "300322"),
  bank("National Investment Bank (NIB)", "050100", "300305"),
  bank("OmniBSIC Bank", "360100", "300324"),
  bank("Prudential Bank", "180100", "300317"),
  bank("Republic Bank", "110100", "300310"),
  bank("Services Integrity Savings and Loans", "300361", null),
  bank("Sinapi Aba Savings and Loans", "240092", null),
  bank("Société Générale Ghana", "090100", null),
  bank("Stanbic Bank", "190100", "300318"),
  bank("Standard Chartered Bank", "020100", "300302"),
  bank("United Bank for Africa (UBA)", "060100", "300325"),
  bank("Universal Merchant Bank (UMB)", "100100", "300309"),
  bank("Zenith Bank Ghana", "120100", "300311"),
];

const byCode = new Map(BANKS.map((each) => [each.code, each]));

// The bank an account is at, or undefined for a code we don't know. Rider apps up to 2026-12 send UBA's code for CalBank:
// the name tells, for new accounts and the ones saved like that.
export function findBank(details: { bankCode?: unknown; bankName?: unknown }): Bank | undefined {
  const { bankCode, bankName } = details;
  const isCalBank = bankCode === "060100" && /^cal ?bank/i.test(String(bankName));
  return byCode.get(isCalBank ? "140100" : String(bankCode));
}
