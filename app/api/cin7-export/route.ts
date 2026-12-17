// Server route: fetch WooCommerce orders in a date window and build the Cin7
// customer-address export (plus the billing/shipping company mismatch list).
// All WooCommerce credentials stay server-side.
//
//   POST /api/cin7-export   { from: "YYYY-MM-DD", to: "YYYY-MM-DD", statuses?: string[] }
//
// Returns the built rows, the mismatch list and some counts. The client turns
// the rows into the downloadable CSV.

import { NextResponse } from "next/server";
import { getConfig, dateWindow, WooError } from "@/lib/woocommerce";
import type { Cin7SourceOrder, Cin7Address } from "@/lib/cin7";

export const runtime = "nodejs";
export const maxDuration = 60;

const PER_PAGE = 100;
const CONCURRENCY = 5;
const MAX_RETRIES = 3;
// "Had a transaction" = a paid/processing order. Overridable per request.
const DEFAULT_STATUSES = ["processing"];

interface WooConfig {
  storeUrl: string;
  authHeader: string;
  defaultStatuses: string[];
}

async function fetchPage(cfg: WooConfig, params: Record<string, string>, page: number) {
  const url = new URL(`${cfg.storeUrl}/wp-json/wc/v3/orders`);
  for (const [k, v] of Object.entries({ ...params, page: String(page) })) url.searchParams.set(k, v);

  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url.toString(), {
        headers: { Authorization: cfg.authHeader, Accept: "application/json" },
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) {
        throw new WooError("WooCommerce rejected the API credentials (401/403).", res.status);
      }
      if (res.status === 429 || res.status >= 500) {
        throw new WooError(`WooCommerce returned ${res.status} on page ${page}.`, res.status);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new WooError(`WooCommerce request failed (${res.status}) on page ${page}. ${text.slice(0, 200)}`, res.status);
      }
      const body = (await res.json()) as unknown[];
      return { res, body };
    } catch (err) {
      lastErr = err;
      if (err instanceof WooError && (err.status === 401 || err.status === 403)) throw err;
      if (attempt < MAX_RETRIES - 1) await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  if (lastErr instanceof Error) throw lastErr;
  throw new WooError(`Failed to fetch page ${page} after ${MAX_RETRIES} attempts.`);
}

const str = (v: unknown): string => (v == null ? "" : String(v));

function toAddress(a: Record<string, unknown> | undefined): Cin7Address {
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

export async function POST(req: Request) {
  try {
    let from = "", to = "", statuses: string[] | undefined;
    try {
      const body = await req.json();
      from = str(body?.from);
      to = str(body?.to);
      if (Array.isArray(body?.statuses)) statuses = body.statuses.map(str).filter(Boolean);
    } catch {
      /* fall through to validation below */
    }
    if (!from || !to) {
      return NextResponse.json({ error: "Provide `from` and `to` as YYYY-MM-DD." }, { status: 400 });
    }

    const cfg = getConfig();
    const win = dateWindow(from, to); // validates the dates, throws WooError if bad
    const statusList = (statuses && statuses.length ? statuses : DEFAULT_STATUSES).join(",");

    const params: Record<string, string> = {
      after: win.after,
      before: win.before,
      status: statusList,
      per_page: String(PER_PAGE),
      orderby: "date",
      order: "asc",
      _fields: "id,number,customer_id,date_created,billing,shipping",
    };

    const first = await fetchPage(cfg, params, 1);
    const totalPages = parseInt(first.res.headers.get("X-WP-TotalPages") ?? "1", 10) || 1;
    const raw: any[] = [...(first.body as any[])];
    for (let start = 2; start <= totalPages; start += CONCURRENCY) {
      const batch: Promise<{ body: unknown[] }>[] = [];
      for (let p = start; p < start + CONCURRENCY && p <= totalPages; p++) batch.push(fetchPage(cfg, params, p));
      const results = await Promise.all(batch);
      for (const r of results) raw.push(...(r.body as any[]));
    }

    const orders: Cin7SourceOrder[] = raw.map((o) => ({
      customerId: Number(o.customer_id ?? 0) || 0,
      email: str(o.billing?.email),
      dateCreated: str(o.date_created ?? o.date_created_gmt),
      billing: toAddress(o.billing),
      shipping: toAddress(o.shipping),
    }));

    // Return the reduced orders for this window; the client stitches windows
    // together and builds the CSV, so each request stays under the function's
    // time limit regardless of the total range.
    return NextResponse.json({
      orders,
      ordersScanned: raw.length,
      rangeLabel: win.label,
      statuses: statusList.split(","),
    });
  } catch (err) {
    const status = err instanceof WooError ? err.status ?? 500 : 500;
    const message = err instanceof Error ? err.message : "Unexpected error building the export.";
    return NextResponse.json({ error: message }, { status });
  }
}
