// Cin7 "Customer Addresses" export: turn WooCommerce orders into the multi-row
// address-import CSV, and flag customers whose billing company differs from
// their shipping company.
//
// IMPORTANT — Cin7 template assumptions (verify against the import template's
// instructions tab before a real import; all the literal values live here so
// they're trivial to change):
//   • Action   column: left BLANK  (per "ignore the Action and IsParent columns")
//   • IsParent column: left BLANK  (same)
//   • AddressType: "Billing" / "Shipping"
//   • AddressDefaultForType: "True" on the one billing and the one shipping row
//   • Country / State: passed through as WooCommerce stores them (ISO-2 code)
//   • Name: the customer's grouping key — billing company, else "First Last".
//     It is identical on every row for a customer so Cin7 groups them.

export const CIN7_HEADERS = [
  "Action",
  "Name",
  "AddressType",
  "AddressDefaultForType",
  "AddressLine1",
  "AddressLine2",
  "City",
  "State",
  "Postcode",
  "Country",
  "IsParent",
] as const;

// --- Tweakable literal values (see note above) ------------------------------
const ACTION_VALUE = ""; // left blank
const IS_PARENT_VALUE = ""; // left blank
const DEFAULT_FOR_TYPE = "True";
const BILLING_TYPE = "Billing";
const SHIPPING_TYPE = "Shipping";
// ---------------------------------------------------------------------------

export interface Cin7Address {
  company: string;
  firstName: string;
  lastName: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
}

/** A single order, reduced to what the export needs. */
export interface Cin7SourceOrder {
  /** WooCommerce customer id; 0 for guests. */
  customerId: number;
  /** Billing email (identity fallback for guests). */
  email: string;
  /** ISO date_created, used to pick a customer's most recent order. */
  dateCreated: string;
  billing: Cin7Address;
  shipping: Cin7Address;
}

export interface Cin7Row {
  Action: string;
  Name: string;
  AddressType: string;
  AddressDefaultForType: string;
  AddressLine1: string;
  AddressLine2: string;
  City: string;
  State: string;
  Postcode: string;
  Country: string;
  IsParent: string;
}

export interface CompanyMismatch {
  name: string;
  customerId: number;
  billingCompany: string;
  shippingCompany: string;
}

export interface Cin7ExportResult {
  rows: Cin7Row[];
  mismatches: CompanyMismatch[];
  customerCount: number;
  /** Orders that carried no usable identity (no customer id and no email). */
  skippedNoIdentity: number;
}

const norm = (s: string) => (s ?? "").trim().toLowerCase();
const clean = (s: string) => (s ?? "").trim();

/** Does an address have anything worth emitting as a row? */
function addressHasContent(a: Cin7Address): boolean {
  return !!(clean(a.address1) || clean(a.city) || clean(a.postcode) || clean(a.company));
}

/** The customer's display/grouping name: billing company, else person name. */
function customerName(billing: Cin7Address): string {
  const company = clean(billing.company);
  if (company) return company;
  return clean(`${clean(billing.firstName)} ${clean(billing.lastName)}`);
}

function addressRow(name: string, type: string, a: Cin7Address): Cin7Row {
  return {
    Action: ACTION_VALUE,
    Name: name,
    AddressType: type,
    AddressDefaultForType: DEFAULT_FOR_TYPE,
    AddressLine1: clean(a.address1),
    AddressLine2: clean(a.address2),
    City: clean(a.city),
    State: clean(a.state),
    Postcode: clean(a.postcode),
    Country: clean(a.country),
    IsParent: IS_PARENT_VALUE,
  };
}

/**
 * Build the Cin7 export from a flat list of orders.
 *
 * Customers are deduped by WooCommerce customer id (guests — id 0 — fall back
 * to billing email). Each customer's address data comes from their MOST RECENT
 * order in the set. A billing row is always emitted; a shipping row only when
 * the shipping address has content.
 */
export function buildCin7Export(orders: Cin7SourceOrder[]): Cin7ExportResult {
  const groups = new Map<string, Cin7SourceOrder>();
  let skippedNoIdentity = 0;

  for (const o of orders) {
    const key =
      o.customerId && o.customerId > 0
        ? `id:${o.customerId}`
        : norm(o.email)
          ? `email:${norm(o.email)}`
          : "";
    if (!key) {
      skippedNoIdentity++;
      continue;
    }
    const existing = groups.get(key);
    // Keep the most recent order for this customer.
    if (!existing || o.dateCreated > existing.dateCreated) groups.set(key, o);
  }

  const rows: Cin7Row[] = [];
  const mismatches: CompanyMismatch[] = [];

  // Stable, readable ordering: by customer name.
  const chosen = [...groups.values()].sort((a, b) =>
    customerName(a.billing).localeCompare(customerName(b.billing), undefined, { sensitivity: "base" }),
  );

  for (const o of chosen) {
    const name = customerName(o.billing);
    rows.push(addressRow(name, BILLING_TYPE, o.billing));
    if (addressHasContent(o.shipping)) {
      rows.push(addressRow(name, SHIPPING_TYPE, o.shipping));
    }

    // Flag a genuine company difference: both present and not equal.
    const bc = clean(o.billing.company);
    const sc = clean(o.shipping.company);
    if (bc && sc && norm(bc) !== norm(sc)) {
      mismatches.push({ name, customerId: o.customerId, billingCompany: bc, shippingCompany: sc });
    }
  }

  return { rows, mismatches, customerCount: chosen.length, skippedNoIdentity };
}

/** Serialise rows to a Cin7-ready CSV string (with a UTF-8 BOM for Excel). */
export function cin7RowsToCsv(rows: Cin7Row[]): string {
  const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [CIN7_HEADERS.join(",")];
  for (const r of rows) {
    lines.push(CIN7_HEADERS.map((h) => cell(String(r[h] ?? ""))).join(","));
  }
  return "\ufeff" + lines.join("\r\n");
}
