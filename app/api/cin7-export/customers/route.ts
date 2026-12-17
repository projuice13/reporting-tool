// Server route: given a batch of WooCommerce customer ids, return each
// customer's saved-address book from the "Saved Addresses for WooCommerce"
// plugin (sa_saved_billing_addresses / sa_saved_shipping_addresses), plus their
// account-default billing/shipping as a fallback.
//
//   POST /api/cin7-export/customers   { ids: number[] }   (up to 100 per call)

import { NextResponse } from "next/server";
import { getConfig, WooError } from "@/lib/woocommerce";
import type { Cin7Address } from "@/lib/cin7";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const str = (v: unknown): string => (v == null ? "" : String(v));

/** A plugin / WooCommerce address object → our Cin7Address shape. */
function toAddress(a: Record<string, unknown> | undefined | null): Cin7Address {
  const o = a ?? {};
  return {
    company: str(o.company),
    firstName: str(o.first_name),
    lastName: str(o.last_name),
    address1: str(o.address_1),
    address2: str(o.address_2),
    city: str(o.city),
    state: str(o.state),
    postcode: str(o.postcode),
    country: str(o.country),
  };
}

/** Meta values arrive parsed, but tolerate a serialised JSON string too. */
function metaValue(meta: any[], key: string): unknown {
  const entry = Array.isArray(meta) ? meta.find((m) => m?.key === key) : undefined;
  let v = entry?.value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      /* leave as string */
    }
  }
  return v;
}

function toAddressList(v: unknown): Cin7Address[] {
  if (!Array.isArray(v)) return [];
  return v.map((a) => toAddress(a as Record<string, unknown>));
}

export async function POST(req: Request) {
  try {
    let ids: number[] = [];
    try {
      const body = await req.json();
      if (Array.isArray(body?.ids)) {
        ids = body.ids.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0);
      }
    } catch {
      /* validated below */
    }
    ids = Array.from(new Set(ids));
    if (ids.length === 0) return NextResponse.json({ customers: [] });
    if (ids.length > 100) {
      return NextResponse.json({ error: "Send at most 100 ids per request." }, { status: 400 });
    }

    const cfg = getConfig();
    const url = new URL(`${cfg.storeUrl}/wp-json/wc/v3/customers`);
    url.searchParams.set("include", ids.join(","));
    url.searchParams.set("per_page", "100");

    const res = await fetch(url.toString(), {
      headers: { Authorization: cfg.authHeader, Accept: "application/json" },
      cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) {
      throw new WooError("WooCommerce rejected the API credentials (401/403).", res.status);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new WooError(`WooCommerce returned ${res.status} fetching customers. ${text.slice(0, 200)}`, res.status);
    }
    const list = (await res.json()) as any[];

    const customers = (Array.isArray(list) ? list : []).map((c) => {
      const meta = Array.isArray(c?.meta_data) ? c.meta_data : [];
      const savedBilling = toAddressList(metaValue(meta, "sa_saved_billing_addresses"));
      const savedShipping = toAddressList(metaValue(meta, "sa_saved_shipping_addresses"));
      const keys = metaValue(meta, "sa_saved_default_address_keys") as
        | { billing?: number; shipping?: number }
        | undefined;

      // Fall back to the account default billing/shipping when the plugin has
      // no saved list for that type.
      const accountBilling = toAddress(c?.billing);
      const accountShipping = toAddress(c?.shipping);
      const billing = savedBilling.length ? savedBilling : [accountBilling];
      const shipping = savedShipping.length ? savedShipping : [accountShipping];

      return {
        customerId: Number(c?.id ?? 0) || 0,
        email: str(c?.email),
        billing,
        shipping,
        defaultBilling: savedBilling.length ? Number(keys?.billing ?? 0) || 0 : 0,
        defaultShipping: savedShipping.length ? Number(keys?.shipping ?? 0) || 0 : 0,
      };
    });

    return NextResponse.json({ customers });
  } catch (err) {
    const status = err instanceof WooError ? err.status ?? 500 : 500;
    const message = err instanceof Error ? err.message : "Unexpected error fetching customers.";
    return NextResponse.json({ error: message }, { status });
  }
}
