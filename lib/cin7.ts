// Cin7 "Customer Addresses" export.
//
// Addresses come from the "Saved Addresses for WooCommerce" plugin, which keeps
// a customer's full address book in user meta (sa_saved_billing_addresses /
// sa_saved_shipping_addresses, with sa_saved_default_address_keys marking the
// default in each). The export emits one row per saved address; guests with no
// account fall back to the billing/shipping on their order.
//
// IMPORTANT — Cin7 template assumptions (all literal values live here so
// they're trivial to change; verify against the template's instructions tab):
//   • Action   column: left BLANK  (per "ignore the Action and IsParent columns")
//   • IsParent column: left BLANK  (same)
//   • AddressType: "Billing" / "Shipping"
//   • AddressDefaultForType: "True" on the plugin's default address of each
//     type, "False" otherwise
//   • Country / State: passed through as WooCommerce stores them (ISO-2 code)
//   • Name: the customer's grouping key — billing company, else "First Last".
//     Identical on every row for a customer so Cin7 groups them.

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
const DEFAULT_TRUE = "True";
const DEFAULT_FALSE = "False";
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

/** A single order, reduced to what phase 1 of the export needs. */
export interface Cin7SourceOrder {
  /** WooCommerce customer id; 0 for guests. */
  customerId: number;
  email: string;
  dateCreated: string;
  billing: Cin7Address;
  shipping: Cin7Address;
}

/** A customer ready to render: their billing + shipping address books. */
export interface Cin7Customer {
  customerId: number;
  email: string;
  billing: Cin7Address[];
  shipping: Cin7Address[];
  /** Index of the default address within each list (-1 if none). */
  defaultBilling: number;
  defaultShipping: number;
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
}

const clean = (s: string) => (s ?? "").trim();
const norm = (s: string) => clean(s).toLowerCase();

function addressHasContent(a: Cin7Address): boolean {
  return !!(clean(a.address1) || clean(a.city) || clean(a.postcode) || clean(a.company));
}

/** The customer's display/grouping name: billing company, else person name. */
function customerName(c: Cin7Customer): string {
  const primary = c.billing[c.defaultBilling] ?? c.billing[0] ?? c.shipping[c.defaultShipping] ?? c.shipping[0];
  if (!primary) return "";
  const company = clean(primary.company);
  if (company) return company;
  return clean(`${clean(primary.firstName)} ${clean(primary.lastName)}`);
}

/** Stable identity of an address, for de-duping within a type. */
function addressKey(a: Cin7Address): string {
  return [a.address1, a.address2, a.city, a.state, a.postcode, a.country, a.company]
    .map(norm)
    .join("|");
}

function makeRow(name: string, type: string, a: Cin7Address, isDefault: boolean): Cin7Row {
  return {
    Action: ACTION_VALUE,
    Name: name,
    AddressType: type,
    AddressDefaultForType: isDefault ? DEFAULT_TRUE : DEFAULT_FALSE,
    AddressLine1: clean(a.address1),
    AddressLine2: clean(a.address2),
    City: clean(a.city),
    State: clean(a.state),
    Postcode: clean(a.postcode),
    Country: clean(a.country),
    IsParent: IS_PARENT_VALUE,
  };
}

/** Emit de-duped rows for one address list; a duplicate keeps the default flag. */
function rowsForList(name: string, type: string, list: Cin7Address[], defaultIdx: number): Cin7Row[] {
  const byKey = new Map<string, Cin7Row>();
  list.forEach((a, i) => {
    if (!addressHasContent(a)) return;
    const key = addressKey(a);
    const isDefault = i === defaultIdx;
    const existing = byKey.get(key);
    if (existing) {
      if (isDefault) existing.AddressDefaultForType = DEFAULT_TRUE;
    } else {
      byKey.set(key, makeRow(name, type, a, isDefault));
    }
  });
  return [...byKey.values()];
}

export function buildCin7Export(customers: Cin7Customer[]): Cin7ExportResult {
  const rows: Cin7Row[] = [];
  const mismatches: CompanyMismatch[] = [];

  const sorted = [...customers].sort((a, b) =>
    customerName(a).localeCompare(customerName(b), undefined, { sensitivity: "base" }),
  );

  for (const c of sorted) {
    const name = customerName(c);
    rows.push(...rowsForList(name, BILLING_TYPE, c.billing, c.defaultBilling));
    rows.push(...rowsForList(name, SHIPPING_TYPE, c.shipping, c.defaultShipping));

    // Mismatch: default billing company vs default shipping company.
    const db = c.billing[c.defaultBilling] ?? c.billing[0];
    const ds = c.shipping[c.defaultShipping] ?? c.shipping[0];
    const bc = clean(db?.company ?? "");
    const sc = clean(ds?.company ?? "");
    if (bc && sc && norm(bc) !== norm(sc)) {
      mismatches.push({ name, customerId: c.customerId, billingCompany: bc, shippingCompany: sc });
    }
  }

  return { rows, mismatches, customerCount: sorted.length };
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
