// TEMPORARY diagnostic: dump one customer's WooCommerce API record so we can
// see whether the "Saved Addresses for WooCommerce" plugin's extra addresses
// are reachable through the REST API (and under which meta key). Safe to delete
// once we've learned what we need. Gated by the site login like every route.
//
//   GET /api/cin7-export/inspect-customer?id=123
//   GET /api/cin7-export/inspect-customer?email=someone@example.com

import { NextResponse } from "next/server";
import { getConfig, WooError } from "@/lib/woocommerce";

export const runtime = "nodejs";
export const maxDuration = 30;
export const dynamic = "force-dynamic";

async function wcGet(cfg: { storeUrl: string; authHeader: string }, path: string) {
  const res = await fetch(`${cfg.storeUrl}/wp-json/wc/v3/${path}`, {
    headers: { Authorization: cfg.authHeader, Accept: "application/json" },
    cache: "no-store",
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text };
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const id = url.searchParams.get("id")?.trim();
    const email = url.searchParams.get("email")?.trim();
    if (!id && !email) {
      return NextResponse.json({ error: "Provide ?id=<customerId> or ?email=<billingEmail>." }, { status: 400 });
    }

    const cfg = getConfig();

    // Resolve the customer object (the list + single endpoints both carry meta_data).
    let customer: any = null;
    if (id) {
      const r = await wcGet(cfg, `customers/${encodeURIComponent(id)}`);
      if (!r.ok) {
        return NextResponse.json(
          { error: `WooCommerce returned ${r.status} for customer id ${id}.`, detail: r.text.slice(0, 300) },
          { status: r.status },
        );
      }
      customer = r.json;
    } else {
      const r = await wcGet(cfg, `customers?email=${encodeURIComponent(email!)}&per_page=1`);
      if (!r.ok) {
        return NextResponse.json(
          { error: `WooCommerce returned ${r.status} searching for ${email}.`, detail: r.text.slice(0, 300) },
          { status: r.status },
        );
      }
      const list = Array.isArray(r.json) ? r.json : [];
      if (list.length === 0) {
        return NextResponse.json({ error: `No customer found with email ${email}.` }, { status: 404 });
      }
      customer = list[0];
    }

    const metaData = Array.isArray(customer?.meta_data) ? customer.meta_data : [];
    // Surface the meta keys up front — the plugin's saved addresses, if exposed,
    // will be one of these (likely a key mentioning "address").
    const metaKeys: string[] = metaData.map((m: any) => String(m?.key ?? ""));
    const addressishMeta = metaData.filter((m: any) => /address|shipping|billing/i.test(String(m?.key ?? "")));

    return NextResponse.json({
      note:
        "If the plugin's saved addresses are reachable via the WooCommerce REST API, they will appear in meta_data below (look under addressishMeta / metaKeys). If they are absent, the read-only WC API does not expose them.",
      customerId: customer?.id ?? null,
      email: customer?.email ?? null,
      defaultBilling: customer?.billing ?? null,
      defaultShipping: customer?.shipping ?? null,
      metaKeys,
      addressishMeta,
      fullMetaData: metaData,
    });
  } catch (err) {
    const status = err instanceof WooError ? err.status ?? 500 : 500;
    const message = err instanceof Error ? err.message : "Unexpected error inspecting the customer.";
    return NextResponse.json({ error: message }, { status });
  }
}
