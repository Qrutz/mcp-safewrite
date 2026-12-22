/**
 * Config pieces the end to end tests share. Field names follow DESIGN.md
 * section 10 and src/types.ts (ServerConfig, ToolConfig).
 */
import { describe } from "vitest";
import { proxyUnavailable, type Sandbox } from "./index.js";

/** describe() that skips the whole block, with the reason in its name, when the proxy is not built. */
export function describeE2E(name: string, fn: () => void) {
  const why = proxyUnavailable();
  if (why) describe.skip(`${name} (skipped: ${why})`, fn);
  else describe(name, fn);
}

export const INVOICE_UNDO = { tool: "void_invoice", args: { id: "$result.id" } };
export const INVOICE_LOOKUP = { tool: "find_invoices", args: { order_id: "$args.order_id" }, found: "$lookup.invoices.0" };
export const CUSTOMER_RESTORE = {
  restore: {
    read: { tool: "get_customer", args: { id: "$args.id" } },
    write: { tool: "update_customer", args: { id: "$args.id", email: "$prior.email", name: "$prior.name" } },
  },
};

/** Payments tool rules used by most tests. `over` replaces or adds per tool. */
export function paymentsTools(over: Record<string, Record<string, unknown>> = {}): Record<string, Record<string, unknown>> {
  const base: Record<string, Record<string, unknown>> = {
    create_invoice: { unique: ["order_id"], undo: INVOICE_UNDO },
    update_customer: { undo: CUSTOMER_RESTORE },
    create_charge: { dryRun: { arg: "dry_run", value: true }, undo: { tool: "refund_charge", args: { charge_id: "$result.id" } } },
  };
  for (const [k, v] of Object.entries(over)) base[k] = { ...(base[k] ?? {}), ...v };
  return base;
}

/** The usual one-server config: payments with reads by name and the tool rules above. */
export function paymentsConfig(sb: Sandbox, opts: { tools?: Record<string, Record<string, unknown>>; server?: Record<string, unknown>; top?: Record<string, unknown>; env?: Record<string, string> } = {}) {
  return {
    servers: {
      payments: sb.payments({ reads: ["get_*", "list_*", "find_*"], tools: opts.tools ?? paymentsTools(), ...(opts.server ?? {}) }, opts.env),
    },
    ...(opts.top ?? {}),
  };
}

export function paymentsAndEmailConfig(sb: Sandbox, opts: { emailTools?: Record<string, Record<string, unknown>>; top?: Record<string, unknown>; tools?: Record<string, Record<string, unknown>> } = {}) {
  return {
    servers: {
      payments: sb.payments({ reads: ["get_*", "list_*", "find_*"], tools: opts.tools ?? paymentsTools() }),
      email: sb.email({
        tools: opts.emailTools ?? {
          send_email: { undo: false, stays: ["The email was delivered to $args.to and cannot be recalled."] },
        },
      }),
    },
    ...(opts.top ?? {}),
  };
}

export const invoiceArgs = (order: string, amount = 100, currency = "EUR") => ({ order_id: order, amount, currency });
