"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import LogoutButton from "@/components/LogoutButton";
import {
  buildCin7Export,
  cin7RowsToCsv,
  type Cin7Row,
  type CompanyMismatch,
  type Cin7SourceOrder,
  type Cin7Customer,
} from "@/lib/cin7";

interface ExportResponse {
  rows: Cin7Row[];
  mismatches: CompanyMismatch[];
  customerCount: number;
  skippedNoIdentity: number;
  ordersScanned: number;
  rangeLabel: string;
  statuses: string[];
}

/** What the orders API returns for a single date window. */
interface WindowResponse {
  orders: Cin7SourceOrder[];
  ordersScanned: number;
  rangeLabel: string;
  error?: string;
}

/** What the customers API returns for a batch of ids. */
interface CustomersResponse {
  customers: Cin7Customer[];
  error?: string;
}

const CUSTOMER_BATCH = 100; // WooCommerce `include` cap per request

/** Turn an HTTP failure into a specific, actionable message. */
function describeExportError(status: number, apiError: string | undefined, raw: string): string {
  if (apiError) return apiError; // our own JSON error — use it verbatim
  switch (status) {
    case 401:
      return "Your session has expired (401). Refresh the page to sign in again.";
    case 404:
      return "Export endpoint not found (404) — this deployment is likely an older build without this tool yet. Promote/redeploy the latest build to production, then retry.";
    case 408:
    case 502:
    case 504:
      return "The export timed out fetching orders from WooCommerce. Try a shorter date range.";
    case 500:
      return "Server error (500) — likely a WooCommerce config or fetch problem. Check the Vercel env vars and logs.";
    default:
      return `Export failed (${status}).${raw ? ` ${raw.slice(0, 160)}` : ""}`;
  }
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function utcYmd(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Split an inclusive [from, to] range into per-calendar-month windows. */
function monthlyChunks(from: string, to: string): { from: string; to: string }[] {
  const chunks: { from: string; to: string }[] = [];
  let cur = from;
  // Guard against a pathological loop; a range is at most a few hundred months.
  for (let i = 0; cur <= to && i < 600; i++) {
    const d = new Date(`${cur}T00:00:00Z`);
    const monthEnd = utcYmd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
    const chunkEnd = monthEnd < to ? monthEnd : to;
    chunks.push({ from: cur, to: chunkEnd });
    const next = new Date(`${chunkEnd}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    cur = utcYmd(next);
  }
  return chunks;
}

/** Default range = the whole previous calendar month. */
function previousMonthRange(): { from: string; to: string } {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const last = new Date(now.getFullYear(), now.getMonth(), 0);
  return { from: ymd(first), to: ymd(last) };
}

export default function Cin7ExportPage() {
  const defaults = previousMonthRange();
  const [from, setFrom] = useState(defaults.from);
  const [to, setTo] = useState(defaults.to);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<string>("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<ExportResponse | null>(null);

  // Temporary diagnostic: inspect one customer's raw WooCommerce API record.
  const [inspectQuery, setInspectQuery] = useState("");
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState("");
  const [inspectResult, setInspectResult] = useState<unknown>(null);

  async function inspectCustomer() {
    const q = inspectQuery.trim();
    if (!q) return;
    setInspectLoading(true);
    setInspectError("");
    setInspectResult(null);
    const param = q.includes("@") ? `email=${encodeURIComponent(q)}` : `id=${encodeURIComponent(q)}`;
    try {
      const res = await fetch(`/api/cin7-export/inspect-customer?${param}`);
      const raw = await res.text();
      let data: any = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        data = null;
      }
      if (!res.ok || !data) {
        setInspectError(data?.error ?? `Lookup failed (${res.status}).${raw ? ` ${raw.slice(0, 160)}` : ""}`);
        return;
      }
      setInspectResult(data);
    } catch {
      setInspectError("Couldn't reach the server for the lookup.");
    } finally {
      setInspectLoading(false);
    }
  }

  const rangeInvalid = !from || !to || from > to;

  async function generate() {
    if (rangeInvalid) return;
    setLoading(true);
    setError("");
    setResult(null);
    setProgress("");

    const networkFail = () =>
      setError(
        "Couldn't reach the server — a request failed before any response. Check you're on the live site and signed in, then try again.",
      );

    try {
      // --- Phase 1: find customers with a processing order in the range. ---
      // Fetch one calendar month at a time so no single request risks the
      // serverless time limit.
      const chunks = monthlyChunks(from, to);
      let ordersScanned = 0;
      // Registered customers: keep the most recent order (for guest fallback
      // we also keep the order's own billing/shipping).
      const registeredIds = new Set<number>();
      const guestOrders = new Map<string, Cin7SourceOrder>(); // keyed by email, latest kept

      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        setProgress(`Fetching orders — month ${i + 1}/${chunks.length}…`);
        const res = await fetch("/api/cin7-export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: c.from, to: c.to }),
        });
        const raw = await res.text();
        let data: WindowResponse | null = null;
        try {
          data = raw ? (JSON.parse(raw) as WindowResponse) : null;
        } catch {
          data = null;
        }
        if (!res.ok || !data || !Array.isArray(data.orders)) {
          setError(describeExportError(res.status, data?.error, raw));
          return;
        }
        ordersScanned += data.ordersScanned ?? data.orders.length;
        for (const o of data.orders) {
          if (o.customerId && o.customerId > 0) {
            registeredIds.add(o.customerId);
          } else {
            const key = (o.email || "").trim().toLowerCase();
            if (!key) continue; // no identity → can't export
            const existing = guestOrders.get(key);
            if (!existing || o.dateCreated > existing.dateCreated) guestOrders.set(key, o);
          }
        }
      }

      // --- Phase 2: fetch each registered customer's saved-address book. ---
      const ids = [...registeredIds];
      const customers: Cin7Customer[] = [];
      const batches = Math.ceil(ids.length / CUSTOMER_BATCH) || 0;
      for (let b = 0; b < batches; b++) {
        setProgress(`Fetching saved addresses — batch ${b + 1}/${batches}…`);
        const slice = ids.slice(b * CUSTOMER_BATCH, (b + 1) * CUSTOMER_BATCH);
        const res = await fetch("/api/cin7-export/customers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: slice }),
        });
        const raw = await res.text();
        let data: CustomersResponse | null = null;
        try {
          data = raw ? (JSON.parse(raw) as CustomersResponse) : null;
        } catch {
          data = null;
        }
        if (!res.ok || !data || !Array.isArray(data.customers)) {
          setError(describeExportError(res.status, data?.error, raw));
          return;
        }
        customers.push(...data.customers);
      }

      // Guests have no account/saved addresses → use their order's addresses.
      for (const o of guestOrders.values()) {
        customers.push({
          customerId: 0,
          email: o.email,
          billing: [o.billing],
          shipping: [o.shipping],
          defaultBilling: 0,
          defaultShipping: 0,
        });
      }

      setProgress("Building CSV…");
      const built = buildCin7Export(customers);
      setResult({
        ...built,
        skippedNoIdentity: 0,
        ordersScanned,
        rangeLabel: `${from} → ${to}`,
        statuses: ["processing"],
      });
    } catch {
      networkFail();
    } finally {
      setLoading(false);
      setProgress("");
    }
  }

  function downloadCsv() {
    if (!result) return;
    const csv = cin7RowsToCsv(result.rows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `cin7-customers-${from}_to_${to}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const mismatchCount = result?.mismatches.length ?? 0;

  const summary = useMemo(() => {
    if (!result) return null;
    return [
      { label: "Customers", value: result.customerCount },
      { label: "CSV rows", value: result.rows.length },
      { label: "Orders scanned", value: result.ordersScanned },
      { label: "Company mismatches", value: mismatchCount },
    ];
  }, [result, mismatchCount]);

  return (
    <main className="px-4 py-10">
      <div className="mx-auto max-w-[720px]">
        <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Cin7 customer export</h1>
            <p className="mt-1 text-sm text-slate-500">
              Export every customer with a <span className="font-medium">processing</span> order in a date
              range, as a Cin7 address-import CSV (one billing + one shipping row per customer).
            </p>
          </div>
          <div className="mt-1 flex gap-2">
            <Link
              href="/"
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
            >
              ← New report
            </Link>
            <LogoutButton />
          </div>
        </header>

        {/* Controls */}
        <section className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex flex-col gap-1 text-sm text-slate-600">
              From
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="rounded-md border border-slate-300 px-3 py-1.5 text-slate-900"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm text-slate-600">
              To
              <input
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className="rounded-md border border-slate-300 px-3 py-1.5 text-slate-900"
              />
            </label>
            <button
              type="button"
              onClick={generate}
              disabled={loading || rangeInvalid}
              className="inline-flex items-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-40"
            >
              {loading ? progress || "Working…" : "Generate export"}
            </button>
          </div>
          {rangeInvalid && (
            <p className="mt-2 text-xs text-red-600">Pick a valid date range (From must be on or before To).</p>
          )}
        </section>

        {error && (
          <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        {result && (
          <>
            <section className="mt-4 rounded-lg border border-slate-200 bg-white p-4">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-800">Export ready</h2>
                <span className="text-xs text-slate-500">{result.rangeLabel}</span>
              </div>
              <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {summary!.map((s) => (
                  <div key={s.label} className="rounded-md bg-slate-50 px-3 py-2">
                    <div className="text-lg font-semibold tabular-nums text-slate-800">{s.value}</div>
                    <div className="text-xs text-slate-500">{s.label}</div>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={downloadCsv}
                disabled={result.rows.length === 0}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                Download CSV
              </button>
              {result.skippedNoIdentity > 0 && (
                <p className="mt-2 text-xs text-slate-400">
                  {result.skippedNoIdentity} order{result.skippedNoIdentity === 1 ? "" : "s"} skipped — no
                  customer id or email to identify them.
                </p>
              )}
            </section>

            {/* Billing vs shipping company mismatches */}
            <section className="mt-4 rounded-lg border border-slate-200 bg-white p-4">
              <h2 className="text-base font-semibold text-slate-800">
                Billing / shipping company mismatches{" "}
                <span className="text-sm font-normal text-slate-500">({mismatchCount})</span>
              </h2>
              <p className="mt-1 text-xs text-slate-500">
                Customers whose billing company differs from their shipping company (based on their most recent
                order in the range). Not part of the CSV — a data-quality check for you.
              </p>
              {mismatchCount === 0 ? (
                <p className="mt-3 text-sm text-slate-500">No mismatches found. 🎉</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                        <th className="px-3 py-2 font-medium">Customer</th>
                        <th className="px-3 py-2 font-medium">Billing company</th>
                        <th className="px-3 py-2 font-medium">Shipping company</th>
                        <th className="px-3 py-2 font-medium">WC customer</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.mismatches.map((m, i) => (
                        <tr key={`${m.customerId}-${i}`} className="border-b border-slate-100">
                          <td className="px-3 py-2 font-medium text-slate-800">{m.name || "—"}</td>
                          <td className="px-3 py-2 text-slate-600">{m.billingCompany}</td>
                          <td className="px-3 py-2 text-slate-600">{m.shippingCompany}</td>
                          <td className="px-3 py-2 tabular-nums text-slate-500">{m.customerId || "guest"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}

        {/* Temporary diagnostic — check whether the Saved Addresses plugin's
            addresses are reachable via the WooCommerce API. */}
        <section className="mt-8 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4">
          <h2 className="text-sm font-semibold text-slate-700">Diagnostic: inspect a customer</h2>
          <p className="mt-1 text-xs text-slate-500">
            Temporary tool. Enter a WooCommerce customer ID or billing email to dump their raw API record, so we
            can see whether the “Saved Addresses” plugin exposes extra addresses via the API (look under{" "}
            <code>addressishMeta</code> / <code>metaKeys</code>).
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <input
              type="text"
              value={inspectQuery}
              onChange={(e) => setInspectQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && inspectCustomer()}
              placeholder="customer ID or email@example.com"
              className="min-w-[240px] flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
            />
            <button
              type="button"
              onClick={inspectCustomer}
              disabled={inspectLoading || !inspectQuery.trim()}
              className="rounded-md bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-40"
            >
              {inspectLoading ? "Looking up…" : "Inspect"}
            </button>
          </div>
          {inspectError && <p className="mt-2 text-sm text-red-600">{inspectError}</p>}
          {inspectResult != null && (
            <pre className="mt-3 max-h-96 overflow-auto rounded-md border border-slate-200 bg-white p-3 text-xs text-slate-700">
              {JSON.stringify(inspectResult, null, 2)}
            </pre>
          )}
        </section>
      </div>
    </main>
  );
}
