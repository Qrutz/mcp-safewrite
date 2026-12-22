// The tools of the payments stub: invoices, charges, customers.
// Used by payments-server.mjs (stdio) and payments-http.mjs (streamable HTTP).
//
// Annotations are honest where present and left out on purpose on some tools,
// so the proxy's classification is exercised both by annotation and by default:
//   with readOnlyHint: get_invoice, find_invoices, get_customer, validate_invoice
//   with write hints:  create_invoice, void_invoice, create_charge, refund_charge
//   none at all:       list_invoices, update_customer, adjust_balance, enable_reports, get_report

import { ToolError, loadState, mutate, newId, requireArgs, stateFile } from "./stub-kit.mjs";

export const INITIAL_PAYMENTS_STATE = {
  invoices: {},
  charges: {},
  customers: {
    cus_1: { id: "cus_1", email: "old@example.test", name: "Ada Example", balance: 0 },
    cus_2: { id: "cus_2", email: "second@example.test", name: "Bob Example", balance: 0 },
  },
  reportsEnabled: false,
};

const CURRENCIES = ["EUR", "USD", "SEK", "GBP"];

export function paymentsTools(onToolsChanged) {
  const file = stateFile("payments");
  const read = () => loadState(file, INITIAL_PAYMENTS_STATE);
  const change = (fn) => mutate(file, INITIAL_PAYMENTS_STATE, fn);

  const checkInvoiceInput = (args) => {
    requireArgs(args, ["order_id", "amount", "currency"]);
    if (typeof args.amount !== "number" || !(args.amount > 0)) throw new ToolError("amount must be a positive number");
    if (!CURRENCIES.includes(args.currency)) throw new ToolError(`currency must be one of ${CURRENCIES.join(", ")}`);
  };

  const tools = [
    {
      name: "create_invoice",
      title: "Create invoice",
      description: "Create an invoice for an order. Returns the invoice as JSON, with its id.",
      inputSchema: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "Your order reference, for example O-1001" },
          amount: { type: "number", description: "Amount in the currency's main unit" },
          currency: { type: "string", enum: CURRENCIES },
          customer_email: { type: "string", description: "Where the invoice is sent" },
        },
        required: ["order_id", "amount", "currency"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run(args) {
        checkInvoiceInput(args);
        return change((s) => {
          const inv = {
            id: newId("inv"),
            order_id: String(args.order_id),
            amount: args.amount,
            currency: args.currency,
            customer_email: args.customer_email ?? null,
            status: "open",
            created_at: new Date().toISOString(),
          };
          s.invoices[inv.id] = inv;
          return inv;
        });
      },
    },
    {
      name: "get_invoice",
      description: "Get one invoice by id.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: true },
      run(args) {
        requireArgs(args, ["id"]);
        const inv = read().invoices[args.id];
        if (!inv) throw new ToolError(`No invoice ${args.id}`);
        return inv;
      },
    },
    {
      name: "find_invoices",
      description: "Find invoices for an order id. Returns {invoices: [...]}; the list is empty when there is none.",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
      annotations: { readOnlyHint: true },
      run(args) {
        requireArgs(args, ["order_id"]);
        const invoices = Object.values(read().invoices).filter((i) => i.order_id === String(args.order_id) && i.status !== "void");
        return { invoices };
      },
    },
    {
      name: "list_invoices",
      description: "List all invoices.",
      inputSchema: { type: "object", properties: {} },
      run() {
        return { invoices: Object.values(read().invoices) };
      },
    },
    {
      name: "void_invoice",
      title: "Void invoice",
      description: "Void an open invoice. The inverse of create_invoice.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      run(args) {
        requireArgs(args, ["id"]);
        return change((s) => {
          const inv = s.invoices[args.id];
          if (!inv) throw new ToolError(`No invoice ${args.id}`);
          if (inv.status === "void") throw new ToolError(`Invoice ${args.id} is already void`);
          inv.status = "void";
          inv.voided_at = new Date().toISOString();
          return inv;
        });
      },
    },
    {
      name: "validate_invoice",
      description: "Check an invoice without creating it. Returns {valid, problems}.",
      inputSchema: {
        type: "object",
        properties: {
          order_id: { type: "string" },
          amount: { type: "number" },
          currency: { type: "string" },
          customer_email: { type: "string" },
        },
      },
      annotations: { readOnlyHint: true },
      run(args) {
        try {
          checkInvoiceInput(args);
          return { valid: true, problems: [], would_create: { order_id: String(args.order_id), amount: args.amount, currency: args.currency } };
        } catch (e) {
          return { valid: false, problems: [e.message] };
        }
      },
    },
    {
      name: "create_charge",
      title: "Charge a customer",
      description: "Charge a customer's card. With dry_run: true the charge is validated and nothing is charged.",
      inputSchema: {
        type: "object",
        properties: {
          amount: { type: "number" },
          currency: { type: "string", enum: CURRENCIES },
          customer: { type: "string", description: "Customer id, for example cus_1" },
          card_token: { type: "string", description: "Card token from the card form" },
          dry_run: { type: "boolean", description: "Validate only, do not charge" },
        },
        required: ["amount", "currency", "customer"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      run(args) {
        requireArgs(args, ["amount", "currency", "customer"]);
        if (!read().customers[args.customer]) throw new ToolError(`No customer ${args.customer}`);
        if (args.dry_run === true) {
          return { dry_run: true, valid: true, would_charge: { amount: args.amount, currency: args.currency, customer: args.customer } };
        }
        return change((s) => {
          const ch = {
            id: newId("ch"),
            amount: args.amount,
            currency: args.currency,
            customer: args.customer,
            card_last4: typeof args.card_token === "string" ? args.card_token.slice(-4) : null,
            status: "succeeded",
            created_at: new Date().toISOString(),
          };
          s.charges[ch.id] = ch;
          return ch;
        });
      },
    },
    {
      name: "refund_charge",
      description: "Refund a charge in full. Accepts the caller's own idempotency_key.",
      inputSchema: {
        type: "object",
        properties: {
          charge_id: { type: "string" },
          idempotency_key: { type: "string", description: "Refunds with the same key run once" },
        },
        required: ["charge_id"],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      run(args) {
        requireArgs(args, ["charge_id"]);
        return change((s) => {
          const ch = s.charges[args.charge_id];
          if (!ch) throw new ToolError(`No charge ${args.charge_id}`);
          if (ch.status === "refunded") throw new ToolError(`Charge ${args.charge_id} is already refunded`);
          ch.status = "refunded";
          return { id: newId("re"), charge_id: ch.id, amount: ch.amount, idempotency_key: args.idempotency_key ?? null };
        });
      },
    },
    {
      name: "get_customer",
      description: "Get one customer by id.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: true },
      run(args) {
        requireArgs(args, ["id"]);
        const c = read().customers[args.id];
        if (!c) throw new ToolError(`No customer ${args.id}`);
        return c;
      },
    },
    {
      name: "update_customer",
      description: "Change a customer's email or name. Returns the customer as it is now.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, email: { type: "string" }, name: { type: "string" } },
        required: ["id"],
      },
      run(args) {
        requireArgs(args, ["id"]);
        return change((s) => {
          const c = s.customers[args.id];
          if (!c) throw new ToolError(`No customer ${args.id}`);
          if (args.email !== undefined) c.email = args.email;
          if (args.name !== undefined) c.name = args.name;
          return c;
        });
      },
    },
    {
      name: "adjust_balance",
      description: "Credit or debit a customer's balance. Give either credit or debit, not both.",
      inputSchema: {
        type: "object",
        oneOf: [
          {
            type: "object",
            properties: { customer: { type: "string" }, credit: { type: "number" } },
            required: ["customer", "credit"],
          },
          {
            type: "object",
            properties: { customer: { type: "string" }, debit: { type: "number" } },
            required: ["customer", "debit"],
          },
        ],
      },
      run(args) {
        requireArgs(args, ["customer"]);
        return change((s) => {
          const c = s.customers[args.customer];
          if (!c) throw new ToolError(`No customer ${args.customer}`);
          if (typeof args.credit === "number") c.balance += args.credit;
          else if (typeof args.debit === "number") c.balance -= args.debit;
          else throw new ToolError("Give credit or debit");
          return { customer: c.id, balance: c.balance };
        });
      },
    },
    {
      name: "enable_reports",
      description: "Turn on reporting. Adds the get_report tool and tells the client the tool list changed.",
      inputSchema: { type: "object", properties: {} },
      run() {
        change((s) => {
          s.reportsEnabled = true;
        });
        setTimeout(() => onToolsChanged?.(), 10);
        return { reports: "enabled" };
      },
    },
  ];

  const reportTool = {
    name: "get_report",
    description: "Totals of all open invoices.",
    inputSchema: { type: "object", properties: {} },
    run() {
      const open = Object.values(read().invoices).filter((i) => i.status === "open");
      return { open_invoices: open.length, total: open.reduce((a, i) => a + i.amount, 0) };
    },
  };

  return () => (read().reportsEnabled ? [...tools, reportTool] : tools);
}
