import { readFileSync } from 'node:fs';

/** A value that the made-up app copies from the row that `through` points to. */
export interface Copy {
  table: string;
  column: string;
  sourceTable: string;
  sourceColumn: string;
  /** The column of `table` that says which row of `sourceTable`. */
  through: string;
}

/** A number that the made-up app only changes by adding or subtracting. */
export interface Counter {
  table: string;
  column: string;
}

export interface Links {
  copies: Copy[];
  counters: Counter[];
}

/** Writes `copy('a.b', 'c.d', 'e')` for "a.b is copied from c.d, through a.e". */
function copy(target: string, source: string, through: string): Copy {
  const [table = '', column = ''] = target.split('.');
  const [sourceTable = '', sourceColumn = ''] = source.split('.');
  return { table, column, sourceTable, sourceColumn, through };
}

function counter(cell: string): Counter {
  const [table = '', column = ''] = cell.split('.');
  return { table, column };
}

/** What is true in each made-up app. The model never sees this. */
export const KEY = {
  // orders.total and order_items.line_total are calculated.
  bookshop: {
    copies: [
      copy('order_items.unit_price', 'books.price', 'book_id'),
      copy('orders.delivery_address', 'customers.address', 'customer_id'),
    ],
    counters: [counter('books.copies_in_stock')],
  },
  // parking_spaces.price has nothing to do with the price of an extra. bookings.nights is calculated.
  hotel: {
    copies: [
      copy('bookings.price_per_night', 'room_types.price_per_night', 'room_type_id'),
      copy('booking_extras.price', 'extras.price', 'extra_id'),
    ],
    counters: [counter('guests.loyalty_points')],
  },
  // job_openings has the same column names as employees, but no connection. Payslips are calculated.
  agency: {
    copies: [
      copy('timesheets.pay_rate', 'employees.pay_rate', 'employee_id'),
      copy('timesheets.billing_rate', 'projects.billing_rate', 'project_id'),
    ],
    counters: [counter('employees.leave_days_left')],
  },
  // A transfer points to two accounts, so the wrong one is easy to pick.
  bank: {
    copies: [
      copy('accounts.interest_rate', 'account_types.interest_rate', 'account_type_id'),
      copy('transfers.from_iban', 'accounts.iban', 'from_account_id'),
      copy('transfers.to_iban', 'accounts.iban', 'to_account_id'),
    ],
    counters: [counter('accounts.balance')],
  },
  // People type in parts.reorder_level and stock_takes.quantity_counted.
  warehouse: {
    copies: [
      copy('purchase_order_lines.cost', 'parts.cost', 'part_id'),
      copy('purchase_orders.payment_days', 'suppliers.payment_days', 'supplier_id'),
    ],
    counters: [counter('parts.quantity_on_hand')],
  },
  // topics.pinned_position is a whole number too, but somebody sets it.
  forum: {
    copies: [copy('replies.author_name', 'members.display_name', 'member_id')],
    counters: [
      counter('members.reputation'),
      counter('topics.reply_count'),
      counter('replies.like_count'),
    ],
  },
  // invoices.amount is calculated.
  clinic: {
    copies: [
      copy('appointments.fee', 'doctors.consultation_fee', 'doctor_id'),
      copy('appointment_treatments.price', 'treatments.price', 'treatment_id'),
      copy('invoices.insurance_number', 'patients.insurance_number', 'patient_id'),
    ],
    counters: [],
  },
  // Nothing to find. A sensor's height is measured from the ground, a station's from the sea.
  weather: { copies: [], counters: [] },
  // vouchers.value never changes. events.seats_left starts at the venue's capacity, then counts down.
  tickets: {
    copies: [copy('tickets.price_paid', 'events.ticket_price', 'event_id')],
    counters: [counter('events.seats_left'), counter('vouchers.remaining_value')],
  },
  // An old system: short names and no foreign keys. inv_hd.tot is calculated.
  ledger: {
    copies: [
      copy('inv_ln.prc', 'art.prc', 'art_no'),
      copy('inv_ln.descr', 'art.descr', 'art_no'),
      copy('inv_hd.disc_pct', 'cust.disc_pct', 'cust_no'),
    ],
    counters: [counter('art.qty')],
  },
} satisfies Record<string, Links>;

export type SchemaName = keyof typeof KEY;
export const SCHEMAS = Object.keys(KEY) as SchemaName[];

/** The tables as SQL, which is all that the model gets to see of them. */
export function readSchema(name: SchemaName): string {
  return readFileSync(new URL(`./schemas/${name}.sql`, import.meta.url), 'utf8');
}
